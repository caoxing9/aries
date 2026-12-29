#!/bin/sh
# Builds aries-relay for x86-64 Linux as one static binary (musl), in
# Docker: relay/dist/aries-relay. Runs on any Linux server, Ubuntu included.
# build-base: the TLS of the push gateway (ring) compiles some C.
set -eu
cd "$(dirname "$0")"
mkdir -p dist
docker run --rm --platform linux/amd64 \
  -v "$PWD/..":/repo -w /repo/relay \
  -v aries-relay-cargo:/usr/local/cargo/registry \
  rust:1-alpine sh -c 'apk add --no-cache build-base>/dev/null && cargo build --release --locked --target-dir /tmp/target && cp /tmp/target/release/aries-relay dist/'
ls -la dist/aries-relay
