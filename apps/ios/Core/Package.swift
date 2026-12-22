// swift-tools-version: 6.0
import PackageDescription

// The Rust core (crates/astra-mobile) as a Swift module. ../build-core.sh writes the library and the bindings.
let package = Package(
    name: "AstraCore",
    platforms: [.iOS(.v18)],
    products: [.library(name: "AstraCore", targets: ["AstraCore"])],
    targets: [
        .binaryTarget(name: "AstraCoreFFI", path: "AstraCoreFFI.xcframework"),
        .target(name: "AstraCore", dependencies: ["AstraCoreFFI"]),
    ],
    swiftLanguageModes: [.v5]
)
