#!/bin/sh
# Builds crates/aries-p2p for the phone being built, as the native build
# asks for it: a static library for iOS (the pod's build phase), a shared
# one for each Android ABI (the module's Gradle task). Optimized always:
# QUIC's crypto unoptimized is slow. Cargo keeps what it built, so a build
# that changed nothing here takes a second.
#
#   build-rust.sh ios <out dir>                  # PLATFORM_NAME, ARCHS from Xcode
#   build-rust.sh android <ndk> <min sdk> <out dir> <abi>...
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
# Xcode and Gradle run this without the login shell's PATH.
PATH="$HOME/.cargo/bin:$PATH"
# Made for size: what a phone downloads (Android's library, stripped, goes
# from 13 MB to 6).
export CARGO_PROFILE_RELEASE_OPT_LEVEL=s CARGO_PROFILE_RELEASE_LTO=true CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
command -v cargo >/dev/null || { echo "error: peer to peer needs Rust (https://rustup.rs)" >&2; exit 1; }

target_dir() {
    cargo metadata --format-version 1 --no-deps --manifest-path "$ROOT/Cargo.toml" |
        sed -n 's/.*"target_directory":"\([^"]*\)".*/\1/p'
}

# A target rustup has not installed yet, added (once).
need() {
    if command -v rustup >/dev/null && ! rustup target list --installed | grep -qx "$1"; then
        rustup target add "$1"
    fi
}

build() { # <triple> <crate type>
    need "$1"
    cargo rustc --locked --release --manifest-path "$ROOT/Cargo.toml" -p aries-p2p --lib \
        --target "$1" --crate-type "$2"
}

case "${1:-}" in
ios)
    OUT="$2/${PLATFORM_NAME:?Xcode sets PLATFORM_NAME}"
    # Xcode's SDKROOT is the phone's: the build scripts, built for this
    # Mac, would link against it.
    unset SDKROOT LIBRARY_PATH
    TARGET="$(target_dir)"
    libs=""
    for arch in ${ARCHS:?Xcode sets ARCHS}; do
        case "$PLATFORM_NAME:$arch" in
        iphoneos:arm64) triple=aarch64-apple-ios ;;
        iphonesimulator:arm64) triple=aarch64-apple-ios-sim ;;
        iphonesimulator:x86_64) triple=x86_64-apple-ios ;;
        *) echo "error: no Rust target for $PLATFORM_NAME $arch" >&2; exit 1 ;;
        esac
        build "$triple" staticlib
        libs="$libs $TARGET/$triple/release/libaries_p2p.a"
    done
    mkdir -p "$OUT"
    # shellcheck disable=SC2086
    lipo -create -output "$OUT/libaries_p2p.a" $libs
    ;;
android)
    NDK="$2" API="$3" OUT="$4"
    shift 4
    HOST="$(ls "$NDK/toolchains/llvm/prebuilt" | head -n 1)"
    BIN="$NDK/toolchains/llvm/prebuilt/$HOST/bin"
    [ -d "$BIN" ] || { echo "error: no NDK toolchain in $NDK" >&2; exit 1; }
    TARGET="$(target_dir)"
    for abi in "$@"; do
        case "$abi" in
        arm64-v8a) triple=aarch64-linux-android clang=aarch64-linux-android ;;
        armeabi-v7a) triple=armv7-linux-androideabi clang=armv7a-linux-androideabi ;;
        x86_64) triple=x86_64-linux-android clang=x86_64-linux-android ;;
        x86) triple=i686-linux-android clang=i686-linux-android ;;
        *) echo "error: no Rust target for the ABI $abi" >&2; exit 1 ;;
        esac
        # The NDK's clang links, and compiles what crates build in C (ring).
        lower="$(echo "$triple" | tr '-' '_')"
        upper="$(echo "$lower" | tr 'a-z' 'A-Z')"
        export "CARGO_TARGET_${upper}_LINKER=$BIN/$clang$API-clang" "CC_$lower=$BIN/$clang$API-clang" "AR_$lower=$BIN/llvm-ar"
        build "$triple" cdylib
        mkdir -p "$OUT/$abi"
        cp "$TARGET/$triple/release/libaries_p2p.so" "$OUT/$abi/"
    done
    ;;
*)
    echo "usage: build-rust.sh ios <out dir> | android <ndk> <min sdk> <out dir> <abi>..." >&2
    exit 2
    ;;
esac
