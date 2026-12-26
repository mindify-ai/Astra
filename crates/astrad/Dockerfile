# syntax=docker/dockerfile:1
# The cloud sandbox image: astrad with git and the usual build tools, for the Cloud Run job the relay runs for
# one person at a time (infra/gcp/sandbox.tf, crates/astra-server/src/sandbox.rs).
# Build from the repository root (BuildKit):
#   docker build -f crates/astrad/Dockerfile -t astrad-sandbox .
# Everything it needs to run arrives as environment variables from the relay (ASTRA_RELAY_URL, ASTRA_TOKEN,
# ASTRA_WORKSPACE, ASTRA_NODE_ID, ASTRA_ME, ASTRA_EXIT_WHEN_IDLE_MINS, ASTRA_CLONE_ROOT). It holds no key of
# anyone's and no cloud permission; its disk is gone when it stops.

FROM rust:1-bookworm AS builder
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake clang \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY fixtures/ fixtures/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p astrad \
    && cp target/release/astrad /usr/local/bin/astrad

FROM debian:bookworm-slim
# What agents reach for in a repository: git, a C toolchain, Python and Node. Add your own in an image built
# FROM this one.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates git openssh-client curl jq ripgrep build-essential pkg-config \
       python3 python3-pip python3-venv nodejs npm \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 astra \
    && mkdir -p /workspace /home/astra/data \
    && chown -R astra:astra /workspace /home/astra
COPY --from=builder /usr/local/bin/astrad /usr/local/bin/astrad
USER astra
WORKDIR /workspace
ENV HOME=/home/astra \
    ASTRA_DATA_DIR=/home/astra/data \
    ASTRA_CLONE_ROOT=/workspace \
    RUST_LOG=info
ENTRYPOINT ["/usr/local/bin/astrad", "run", "--no-mdns"]
