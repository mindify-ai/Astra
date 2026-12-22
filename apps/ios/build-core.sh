#!/usr/bin/env bash
# Builds the Rust core (crates/astra-mobile) for iPhones and the simulator and writes its Swift bindings into Core/.
# Run it before opening the project, and again after changing Rust. Needs a Mac with Xcode and the Rust targets:
#   rustup target add aarch64-apple-ios aarch64-apple-ios-sim
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
targets=(aarch64-apple-ios aarch64-apple-ios-sim)
export IPHONEOS_DEPLOYMENT_TARGET=18.0
cd "$root"

for target in "${targets[@]}"; do
  # `rustc --crate-type`: only the static library; the crate's cdylib is for Android.
  cargo rustc -p astra-mobile --lib --release --crate-type staticlib --target "$target"
done

# The bindings come from a library built for this Mac: release builds are stripped of what they are made from.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
env -u IPHONEOS_DEPLOYMENT_TARGET cargo build -p astra-mobile --lib
env -u IPHONEOS_DEPLOYMENT_TARGET cargo run -q -p astra-mobile --features bindgen --bin astra-mobile-bindgen -- \
  generate --language swift --no-format --out-dir "$work" target/debug/libastra_mobile.dylib
mkdir "$work/headers"
mv "$work/AstraCoreFFI.h" "$work/headers/"
mv "$work/AstraCoreFFI.modulemap" "$work/headers/module.modulemap"
mv "$work/AstraCore.swift" "$here/Core/Sources/AstraCore/"

libraries=()
for target in "${targets[@]}"; do
  libraries+=(-library "target/$target/release/libastra_mobile.a" -headers "$work/headers")
done
rm -rf "$here/Core/AstraCoreFFI.xcframework"
xcodebuild -create-xcframework "${libraries[@]}" -output "$here/Core/AstraCoreFFI.xcframework"
