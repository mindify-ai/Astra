# Astra game-dev desktop (Unreal Engine)

A GPU workstation image for game development: an Ubuntu 26.04 desktop with the Unreal Engine toolchain, streamed
to Astra's desktop viewer, or to any browser, in real time. Rent a GPU in Astra (_GPU compute_), boot this
image, and press **Desktop** on the machine.

- **The stream.** [Selkies](https://github.com/selkies-project/selkies) 2.3 (MPL-2.0) captures the X11 session
  and encodes it on the GPU with NVENC (H.264 by default; H.265, AV1, VP9 and VP8 too). It sends the video over
  WebSockets on one port, 8080. The image starts at **120 fps and 30 Mbit/s**, and allows up to 240 fps and
  150 Mbit/s. Change these while the session runs from the stream's side menu, or set them when you start it
  (see the settings table below). The browser decodes the video in hardware. Keyboard, mouse, pointer lock (for
  mouse-look in a viewport), gamepads, the clipboard and sound all work.
- **The toolchain.** clang/lld 21, CMake, Ninja, Python 3, git with git-lfs, the Vulkan loader, and the X11, NSS
  and SDL libraries the editor loads. The NVIDIA driver, its Vulkan driver and NVENC come from the host, through
  the NVIDIA Container Toolkit.
- **The editor.** Run `unreal-editor [Game.uproject]`, or use _Unreal Editor_ in the start menu. It opens on
  Vulkan with vsync off. Set `ASTRA_UE_AUTOSTART=true` to open it when the session starts, and `UE_PROJECT` to
  choose the project it opens.

## Unreal Engine itself

Unreal Engine is under the [Unreal Engine EULA](https://www.unrealengine.com/eula), which does not allow anyone
to redistribute its binaries. This image therefore comes in two targets.

| Target              | What it holds                                                       | Where it may go                    |
| ------------------- | ------------------------------------------------------------------- | ---------------------------------- |
| `gamedev` (default) | Everything above, **no engine**                                     | Anywhere, public registries too    |
| `unreal`            | `gamedev` plus the editor, copied from Epic's own development image | **Private registries only**        |

Every route below needs a GitHub account linked to your Epic Games account
([how](https://www.unrealengine.com/ue-on-github)).

1. **Build it on the machine.** Open a terminal on the desktop and run `ue-install 5.6` (a branch or tag of
   `EpicGames/UnrealEngine`). It asks for a GitHub token, or reads `GITHUB_TOKEN`. The token is passed to git for
   that run only and is not stored. The build needs about 150 GB of disk and takes an hour or more on 16 cores.
   Keep `/opt/unreal-engine` on storage that outlives the machine: a Glows.AI snapshot, or a persistent disk.
2. **Bake it into a private image.** Run `docker login ghcr.io` with the Epic-linked account, then:

   ```bash
   docker build --target unreal --build-arg UE_VERSION=5.6 \
     -t registry.example.com/you/astra-unreal:5.6 images/unreal-gamedev
   docker push registry.example.com/you/astra-unreal:5.6
   ```

   `UE_VERSION` picks `ghcr.io/epicgames/unreal-engine:dev-slim-<version>`, and `UNREAL_IMAGE` overrides the
   whole reference. The result is 40 GB or more.
3. **Mount one you already built:** `-v /data/UnrealEngine:/opt/unreal-engine`.

## Reaching the desktop

`ASTRA_DESKTOP_ACCESS` decides who can reach port 8080.

- **`tunnel`** (default). The desktop listens on the machine's loopback only and asks for no login. Only someone
  who can sign in to the machine over SSH can reach it. Astra's viewer opens that SSH tunnel for you (your keys,
  never a password), and SSH also encrypts the stream. From a terminal, run
  `ssh -N -L 8080:127.0.0.1:8080 user@machine` and open <http://127.0.0.1:8080>.
- **`public`**. The desktop listens on every interface and asks for a login: user `ubuntu`, password `PASSWD`.
  It will not start without a password of your own. Use this mode when the provider publishes the port over
  HTTPS, as a Glows.AI HTTP port does. If the provider's proxy rewrites the `Host` header, also set
  `SELKIES_ALLOWED_ORIGINS=https://<the address it gives you>`.

### Lambda, Google Cloud, or any VM with an NVIDIA GPU

Rent the machine in Astra, then on the machine run:

```bash
docker run -d --name gamedev --gpus all --network host --shm-size=4g \
  -v ue:/opt/unreal-engine -v projects:/home/ubuntu/Projects \
  ghcr.io/mindify-ai/astra-gamedev:<version>
```

`--network host` puts the desktop on the VM's own loopback, where Astra's tunnel arrives. `--gpus` needs the
NVIDIA Container Toolkit on the VM; if Docker says it cannot find a GPU device, install the toolkit first. Then
press **Desktop** on the machine in Astra.

### Glows.AI

1. On the GPU screen, choose Glows.AI. Under _Image_, add this image by its registry link. Glows.AI takes no
   registry credentials, so the link must be one it can pull: the public `gamedev` target, not a private
   `unreal` image.
2. Under _Startup and ports_, set the environment to `ASTRA_DESKTOP_ACCESS=public` and `PASSWD=<a password>`, and
   expose HTTP port `8080`.
3. Once the machine runs, press **Desktop** and choose _Provider address_. The desktop asks for the `ubuntu`
   login.

## Settings worth knowing

| Variable                            | Default                                        | Meaning                                                             |
| ----------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------- |
| `ASTRA_DESKTOP_ACCESS`              | `tunnel`                                       | `tunnel` (loopback, no login) or `public` (every interface, login) |
| `PASSWD`                            | (placeholder, refused in `public`)             | The `ubuntu` login in `public` mode                                 |
| `SELKIES_FRAMERATE`                 | `120,8-240`                                    | Starting frame rate, then the range the side menu allows            |
| `SELKIES_VIDEO_BITRATE`             | `30000,1000-150000`                            | kbit/s: starting bitrate, then the allowed range                    |
| `SELKIES_ENCODER`                   | `h264enc,…`                                    | The first item is the default encoder                               |
| `SELKIES_MANUAL_WIDTH` / `…_HEIGHT` | (follows the viewer)                           | Lock the resolution, e.g. 2560×1440                                 |
| `SELKIES_FRAME_ANCESTORS`           | `'self'` and the Astra desktop app's origins   | Pages allowed to show the stream in a frame                         |
| `ASTRA_UE_AUTOSTART` / `UE_PROJECT` | `false` / (none)                               | Open the editor with the session, on this project                   |
| `UE_ROOT`                           | `/opt/unreal-engine`                           | Where the engine is                                                 |

Every other Selkies setting is in
[its settings reference](https://github.com/selkies-project/selkies/blob/main/docs/settings.md).

## Building and checking it

```bash
docker build -t astra-gamedev images/unreal-gamedev
docker run --rm -e ASTRA_DESKTOP_ACCESS=public astra-gamedev   # refuses: no password
```

The `gamedev` target is built, and pushed to `ghcr.io/<owner>/astra-gamedev` on a version tag, by the release
workflow (`.github/workflows/release.yml`). The `unreal` target is never built in CI.
