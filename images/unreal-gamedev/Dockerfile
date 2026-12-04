# syntax=docker/dockerfile:1
# Astra game-dev desktop: an Unreal Engine workstation for a rented GPU, streamed to Astra's desktop viewer (or
# any browser) at up to 240 frames per second.
#
# The desktop and the stream are Selkies (https://github.com/selkies-project/selkies, MPL-2.0): an X11 session
# encoded on the GPU with NVENC and sent over WebSockets on one port, 8080. This layer adds the Unreal toolchain
# (clang, Vulkan, git-lfs, the editor's system libraries), stream defaults for interactive 3D work, and the way
# Astra reaches the desktop. See README.md beside this file.
#
# Two targets, because Unreal Engine is licensed under the Unreal Engine EULA and may not be redistributed:
#
#   gamedev  No engine. Safe to push anywhere, public registries included. Run `ue-install` once on the machine
#            to build the engine from Epic's GitHub repository, or mount a built engine at /opt/unreal-engine.
#
#   unreal   gamedev plus the engine, copied from Epic's own container image. Building it needs a GitHub account
#            linked to an Epic Games account (`docker login ghcr.io`), and the result is for your own use: push it
#            to a PRIVATE registry only.
#
#   docker build -t astra-gamedev images/unreal-gamedev
#   docker build --target unreal --build-arg UE_VERSION=5.6 -t registry.example.com/you/astra-unreal:5.6 \
#     images/unreal-gamedev

ARG SELKIES_IMAGE=ghcr.io/selkies-project/selkies/desktop:2.3.0-ubuntu26.04
ARG UE_VERSION=5.6
ARG UNREAL_IMAGE=ghcr.io/epicgames/unreal-engine:dev-slim-${UE_VERSION}

FROM ${SELKIES_IMAGE} AS gamedev

LABEL org.opencontainers.image.title="Astra game-dev desktop"
LABEL org.opencontainers.image.description="Unreal Engine toolchain on a Selkies desktop streamed with NVENC at up to 240 fps; no engine binaries"
LABEL org.opencontainers.image.source="https://github.com/mindify-ai/astra"

ARG DEBIAN_FRONTEND=noninteractive

# Selkies images are rootless (uid 1000) and install packages under fakeroot. Its setuid files are released for
# the install and restored after, as the Selkies image documentation prescribes.
USER 0
SHELL ["/bin/sh", "-c"]
RUN selkies-privileged-files release
USER 1000
SHELL ["/usr/bin/fakeroot", "--", "/bin/sh", "-c"]
# What building and running the editor needs beyond the desktop: the compiler Unreal's Linux toolchain falls
# back to, the build tools its setup scripts call, git-lfs for game assets, the Vulkan loader (the NVIDIA driver
# and its Vulkan ICD come from the host through the NVIDIA container toolkit), and the editor's X11 and audio
# libraries.
RUN apt-get update && apt-get install --no-install-recommends -y \
        build-essential clang lld cmake ninja-build pkg-config \
        git git-lfs openssh-client rsync unzip xz-utils zip \
        python3 python3-venv \
        libvulkan1 vulkan-tools \
        libxcursor1 libxi6 libxinerama1 libxrandr2 libxss1 libxkbcommon-x11-0 \
        libnss3 libsecret-1-0 libsdl2-2.0-0 libicu-dev \
        xdg-utils && \
    git lfs install --system && \
    rm -rf /var/lib/apt/lists/*
USER 0
SHELL ["/bin/sh", "-c"]
RUN selkies-privileged-files restore

COPY --chmod=755 astra-desktop-entrypoint ue-install unreal-editor /usr/local/bin/
COPY --chmod=644 unreal-editor.desktop /usr/share/applications/unreal-editor.desktop
# The Selkies service always listens on every interface (`--public`): the container's published port is its
# boundary. Here the entrypoint picks instead (ASTRA_SELKIES_LISTEN), so a tunnel-only desktop stays on the
# loopback. The build fails if the line it replaces ever changes.
RUN sed -i 's|^exec "${selkies}" --public --port=|exec "${selkies}" ${ASTRA_SELKIES_LISTEN:---public} --port=|' \
        /etc/selkies-entrypoint.sh && \
    grep -q 'ASTRA_SELKIES_LISTEN:---public' /etc/selkies-entrypoint.sh
# Opens the editor when the session starts, if asked to (ASTRA_UE_AUTOSTART) and the engine is there.
RUN printf '%s\n' \
        '# Astra: open Unreal Editor with the session when ASTRA_UE_AUTOSTART is true.' \
        'case "${ASTRA_UE_AUTOSTART:-false}" in true|1) unreal-editor --if-installed & ;; esac' \
        >> /etc/xdg/openbox/autostart && \
    install -d -o 1000 -g 1000 /opt/unreal-engine /home/ubuntu/Projects
USER 1000

# The engine: built by `ue-install`, copied in by the `unreal` target, or mounted.
ENV UE_ROOT=/opt/unreal-engine
ENV PATH="/opt/unreal-engine/Engine/Binaries/Linux:${PATH}"

# How the desktop is reached (astra-desktop-entrypoint): `tunnel` (the default) serves it on the loopback only,
# with no login, for an SSH port forward such as Astra's viewer opens; `public` serves it on every interface and
# requires PASSWD, for a provider's HTTPS port (Glows.AI's HTTP port).
ENV ASTRA_DESKTOP_ACCESS=tunnel
# TLS comes from the SSH tunnel or the provider's HTTPS proxy, and a self-signed certificate would stop the viewer.
ENV SELKIES_ENABLE_HTTPS=false
# Astra's desktop app shows the stream in a frame; a page the list does not name gets an empty one.
ENV SELKIES_FRAME_ANCESTORS="'self',tauri://localhost,http://tauri.localhost,https://tauri.localhost"
# Interactive 3D: start at 120 fps and allow up to 240; start at 30 Mbit/s and allow up to 150. The viewer's side
# menu changes both while the session runs. H.264 on NVENC decodes in hardware in every browser.
ENV SELKIES_FRAMERATE="120,8-240"
ENV SELKIES_VIDEO_BITRATE="30000,1000-150000"
ENV SELKIES_ENCODER="h264enc,h265enc,av1enc,vp9enc,vp8enc,jpeg"
# Unreal binds Control+Shift chords of its own; the viewer's side menu still reaches every function.
ENV SELKIES_KEYBOARD_SHORTCUTS=false

WORKDIR /home/ubuntu
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/astra-desktop-entrypoint"]

# The engine itself. Epic's development image holds an installed build of the editor; only that tree is copied.
FROM ${UNREAL_IMAGE} AS engine

FROM gamedev AS unreal
COPY --from=engine --chown=1000:1000 /home/ue4/UnrealEngine /opt/unreal-engine
LABEL org.opencontainers.image.description="Unreal Engine on a Selkies desktop streamed with NVENC; contains Unreal Engine: private registries only (Unreal Engine EULA)"

# The default target is the one without the engine: a plain `docker build` never pulls Epic's image.
FROM gamedev
