// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "CoByte",
    defaultLocalization: "en",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "CoByteCore", targets: ["CoByteCore"]),
        .library(name: "CoByteUI", targets: ["CoByteUI"]),
        .library(name: "CoBytePluginUI", targets: ["CoBytePluginUI"]),
        .executable(name: "CoByteApp", targets: ["CoByteApp"]),
    ],
    targets: [
        .target(name: "CoByteCore"),
        .target(
            name: "CoBytePluginUI",
            dependencies: ["CoByteCore"],
            resources: [
                .process("Resources"),
            ]
        ),
        .target(name: "CoByteUI", dependencies: ["CoByteCore", "CoBytePluginUI"]),
        .executableTarget(name: "CoByteApp", dependencies: ["CoByteCore", "CoByteUI", "CoBytePluginUI"]),
        .testTarget(name: "CoByteCoreTests", dependencies: ["CoByteCore"]),
        .testTarget(name: "CoBytePluginUITests", dependencies: ["CoByteCore", "CoBytePluginUI"]),
    ]
)
