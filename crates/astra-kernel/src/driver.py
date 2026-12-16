# Astra's kernel driver: starts one Jupyter kernel with jupyter_client and relays it over this process's
# standard streams, one JSON object per line. The desktop app runs it with the interpreter of the environment
# the notebook runs in (`python -c <this file> <config>`), sends commands on stdin, and reads events on stdout.
#
# Commands:  {"cmd": "execute", "id": ..., "code": ...} | {"cmd": "interrupt"} | {"cmd": "restart"}
#            | {"cmd": "shutdown"}; the end of stdin stops the kernel too, so it never outlives the app.
# Events:    {"type": "state", "state": "starting" | "restarting" | "dead", "message"?}
#            {"type": "ready", "language", "version", "displayName"}
#            {"type": "iopub", "request": id | null, "msgType", "content"}   (the kernel's own messages)
#            {"type": "reply", "request": id, "status": "ok" | "error" | "aborted", "executionCount"}
#            {"type": "failed", "reason": "noClient" | "noKernel" | "spec" | "start", "message"}
#
# One thread owns the kernel's sockets (they are not safe to share); another only reads stdin into a queue.
import sys

# `python -c` puts the working folder first on the import path: a file there must never stand in for a module.
if sys.path and sys.path[0] == "":
    del sys.path[0]

import json
import os
import queue
import signal
import threading
import time

# Events go out on the stream this process was given; everything else that prints (the kernel inherits these
# streams) is sent to stderr, so a stray line can never be read as an event.
_out = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
os.dup2(2, 1)

READY_TIMEOUT = 60.0


def emit(event):
    _out.write(json.dumps(event, default=str, separators=(",", ":")))
    _out.write("\n")
    _out.flush()


def read_commands(commands):
    stdin = sys.stdin.buffer
    while True:
        line = stdin.readline()
        if not line:
            break
        try:
            command = json.loads(line.decode("utf-8"))
        except ValueError:
            continue
        if isinstance(command, dict):
            commands.put(command)
    commands.put({"cmd": "eof"})


def main():
    config = json.loads(sys.argv[1])
    try:
        from jupyter_client.kernelspec import KernelSpec, KernelSpecManager
        from jupyter_client.manager import KernelManager
    except Exception as err:  # noqa: BLE001
        emit({"type": "failed", "reason": "noClient", "message": str(err)})
        return 3

    if config.get("spec"):
        try:
            spec = KernelSpec.from_resource_dir(config["spec"])
        except Exception as err:  # noqa: BLE001
            emit({"type": "failed", "reason": "spec", "message": str(err)})
            return 3
    else:
        # This environment's own Python, whatever a kernel named "python3" elsewhere points at.
        try:
            import ipykernel  # noqa: F401
        except Exception as err:  # noqa: BLE001
            emit({"type": "failed", "reason": "noKernel", "message": str(err)})
            return 3
        spec = KernelSpec(
            argv=[sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
            display_name="Python 3 (ipykernel)",
            language="python",
        )

    class Specs(KernelSpecManager):
        def get_kernel_spec(self, kernel_name, *args, **kwargs):
            return spec

    commands = queue.Queue()
    threading.Thread(target=read_commands, args=(commands,), daemon=True).start()

    def terminate(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, terminate)

    manager = KernelManager(kernel_name="astra", kernel_spec_manager=Specs())
    client = None
    graceful = False
    try:
        emit({"type": "state", "state": "starting"})
        try:
            manager.start_kernel(cwd=config.get("cwd") or None)
        except Exception as err:  # noqa: BLE001
            emit({"type": "failed", "reason": "start", "message": str(err)})
            return 4
        client = manager.client()
        client.start_channels()

        requests = {}  # the kernel's message id -> the app's request id
        held = []  # execute commands that arrived before the kernel was ready
        phase = "starting"  # starting | ready | dead
        started = time.time()
        next_probe = 0.0
        next_alive = time.time() + 1.0
        info = None
        heard = False  # a message arrived on IOPub, so outputs will not be missed

        def execute(command):
            code = command.get("code")
            request = command.get("id")
            if not isinstance(code, str) or not isinstance(request, str):
                return
            message_id = client.execute(code, allow_stdin=False, stop_on_error=True)
            requests[message_id] = request

        def drain_iopub(wait):
            count = 0
            while count < 500:
                try:
                    message = client.get_iopub_msg(timeout=wait if count == 0 else 0)
                except queue.Empty:
                    break
                count += 1
                parent = message.get("parent_header") or {}
                emit(
                    {
                        "type": "iopub",
                        "request": requests.get(parent.get("msg_id")),
                        "msgType": message.get("msg_type") or message["header"]["msg_type"],
                        "content": message.get("content") or {},
                    }
                )
            return count

        while True:
            stop = False
            while True:
                try:
                    command = commands.get_nowait()
                except queue.Empty:
                    break
                name = command.get("cmd")
                if name == "execute":
                    if phase == "ready":
                        execute(command)
                    elif phase == "starting":
                        held.append(command)
                    else:
                        emit(
                            {
                                "type": "reply",
                                "request": command.get("id"),
                                "status": "aborted",
                                "executionCount": None,
                            }
                        )
                elif name == "interrupt":
                    if phase != "dead":
                        try:
                            manager.interrupt_kernel()
                        except Exception as err:  # noqa: BLE001
                            sys.stderr.write("interrupt failed: %s\n" % err)
                elif name == "restart":
                    emit({"type": "state", "state": "restarting"})
                    try:
                        manager.restart_kernel(now=False)
                    except Exception as err:  # noqa: BLE001
                        phase = "dead"
                        emit({"type": "state", "state": "dead", "message": str(err)})
                        continue
                    # What the old kernel still had to say is not the new one answering.
                    while True:
                        try:
                            client.get_iopub_msg(timeout=0)
                        except queue.Empty:
                            break
                    requests.clear()
                    del held[:]
                    phase = "starting"
                    started = time.time()
                    next_probe = 0.0
                    info = None
                    heard = False
                elif name == "shutdown":
                    graceful = True
                    stop = True
                elif name == "eof":
                    stop = True
            if stop:
                break

            if drain_iopub(0.05):
                heard = True

            while True:
                try:
                    message = client.get_shell_msg(timeout=0)
                except queue.Empty:
                    break
                kind = message.get("msg_type") or message["header"]["msg_type"]
                content = message.get("content") or {}
                if kind == "kernel_info_reply":
                    info = content
                elif kind == "execute_reply":
                    parent = message.get("parent_header") or {}
                    request = requests.get(parent.get("msg_id"))
                    if request is not None:
                        emit(
                            {
                                "type": "reply",
                                "request": request,
                                "status": content.get("status") or "ok",
                                "executionCount": content.get("execution_count"),
                            }
                        )

            now = time.time()
            if phase == "starting":
                if info is not None and heard:
                    phase = "ready"
                    language = info.get("language_info") or {}
                    emit(
                        {
                            "type": "ready",
                            "language": language.get("name") or spec.language or "",
                            "version": language.get("version"),
                            "displayName": spec.display_name or "",
                        }
                    )
                    for command in held:
                        execute(command)
                    del held[:]
                elif now - started > READY_TIMEOUT:
                    phase = "dead"
                    emit(
                        {
                            "type": "state",
                            "state": "dead",
                            "message": "The kernel didn't answer in %d seconds." % READY_TIMEOUT,
                        }
                    )
                elif now >= next_probe:
                    client.kernel_info()
                    next_probe = now + 1.0

            if now >= next_alive:
                next_alive = now + 1.0
                if phase != "dead" and not manager.is_alive():
                    phase = "dead"
                    del held[:]
                    emit({"type": "state", "state": "dead", "message": "The kernel stopped."})
        return 0
    finally:
        try:
            if client is not None:
                client.stop_channels()
        except Exception:  # noqa: BLE001
            pass
        try:
            manager.shutdown_kernel(now=not graceful)
        except BaseException:  # noqa: BLE001
            try:
                manager.shutdown_kernel(now=True)
            except BaseException:  # noqa: BLE001
                pass


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BrokenPipeError:
        sys.exit(0)
