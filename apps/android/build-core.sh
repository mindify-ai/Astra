#!/usr/bin/env bash
# Builds the Rust core (crates/astra-mobile) for Android and writes its Kotlin bindings.
# Gradle runs this before every build. Needs ANDROID_NDK_HOME (r28 or later, for 16 KB pages) and the Rust targets:
#   rustup target add aarch64-linux-android x86_64-linux-android
# Usage: build-core.sh <output directory>
set -euo pipefail

out="$1"
root="$(cd "$(dirname "$0")/../.." && pwd)"
min_sdk=29
profile="${ASTRA_CORE_PROFILE:-release}"
: "${ANDROID_NDK_HOME:?set ANDROID_NDK_HOME to an Android NDK}"

case "$(uname -s)" in
  Darwin) host=darwin-x86_64 ;;
  *) host=linux-x86_64 ;;
esac
bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/$host/bin"
cd "$root"

for pair in aarch64-linux-android:arm64-v8a x86_64-linux-android:x86_64; do
  triple="${pair%%:*}"
  abi="${pair##*:}"
  under="${triple//-/_}"
  upper="$(printf '%s' "$under" | tr '[:lower:]' '[:upper:]')"
  clang="$bin/$triple$min_sdk-clang"
  env "CC_$under=$clang" "CXX_$under=$clang++" "AR_$under=$bin/llvm-ar" \
    "CARGO_TARGET_${upper}_LINKER=$clang" \
    cargo build -p astra-mobile --lib --profile "$profile" --target "$triple"
  mkdir -p "$out/jniLibs/$abi"
  cp "target/$triple/$([ "$profile" = dev ] && echo debug || echo "$profile")/libastra_mobile.so" "$out/jniLibs/$abi/"
done

# The bindings come from a library built for this computer: release builds are stripped of what they are made from.
cargo build -p astra-mobile --lib
library="$(find target/debug -maxdepth 1 -name 'libastra_mobile.so' -o -maxdepth 1 -name 'libastra_mobile.dylib' | head -n 1)"
cargo run -q -p astra-mobile --features bindgen --bin astra-mobile-bindgen -- \
  generate --language kotlin --no-format --out-dir "$out/kotlin" "$library"
