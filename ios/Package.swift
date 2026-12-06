// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "CoByte",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "CoByteCore", targets: ["CoByteCore"]),
        .library(name: "CoByteUI", targets: ["CoByteUI"]),
        .library(name: "CoBytePluginUI", targets: ["CoBytePluginUI"]),
        .executable(name: "CoByteApp", targets: ["CoByteApp"]),
    ],
    targets: [
        .target(name: "CoByteCore"),
        .target(name: "CoByteUI"),
        .target(name: "CoBytePluginUI"),
        .executableTarget(name: "CoByteApp", dependencies: ["CoByteUI"]),
        .testTarget(name: "CoByteCoreTests", dependencies: ["CoByteCore"]),
    ]
)
