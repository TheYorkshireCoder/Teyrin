// swift-tools-version: 6.0
import PackageDescription

// Everything the iPhone app does that isn't a screen. It also builds for the
// Mac, so its tests run without a simulator.
let package = Package(
    name: "TeyrinCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "TeyrinCore", targets: ["TeyrinCore"])],
    targets: [
        .target(name: "TeyrinCore"),
        .testTarget(name: "TeyrinCoreTests", dependencies: ["TeyrinCore"]),
    ]
)
