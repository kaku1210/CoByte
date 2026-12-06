# CoByte for iOS · Phase 0

The top-level `ios/` directory gives the native client its own Swift Package,
toolchain, and build graph. SwiftPM resolves the package without pnpm, Node, or
third-party packages. The minimum deployment targets are iOS 17 and macOS 14.

## Build and test

From the repository root, use macOS 14 or later with an Apple Swift 5.9 or newer
toolchain and the Apple SDKs installed.

```sh
swift build --package-path ios
swift test --package-path ios
```

These commands build and test the macOS host targets. The core tests use
in-memory fixtures and require no network, accounts, or signing credentials.

## Targets

- `CoByteCore` defines the request envelope, CryptoKit primitives, and binary frame codec.
- `CoByteUI` contains the SwiftUI root view.
- `CoBytePluginUI` reserves a module for native plugin UI.
- `CoByteApp` is the minimal SwiftUI executable entry point.
- `CoByteCoreTests` checks the envelope, framing, signatures, and key derivation.

## Phase 0 boundary

The local frame codec prefixes opaque payload bytes with `0xc1` for requests
or `0xc2` for replies. Each input buffer holds one complete frame. The golden
test uses a sorted JSON envelope as its fixture payload. The deployed gateway
assigns different layouts to these tags, so gateway interoperability requires
a future wire adapter and integration tests.

The request AAD includes the `cobyte-ios-phase0/request` domain followed by a
zero byte, the UTF-8 device ID byte count, the device ID bytes, the 16 UUID bytes,
and the timestamp as Float64 seconds since Foundation's reference date
(2001-01-01 UTC). The byte count is UInt64, and both numeric fields are big-endian.
The ECDSA proof covers this header followed by the encrypted body. CryptoKit
generates a separate GCM IV and stores it with the ciphertext and authentication tag.

The package leaves pairing, key storage, replay prevention, live networking,
native plugin rendering, signed app packaging, APNs server integration, and
Phase 1 chat UI to later work. The existing mobile shell and Capacitor are
outside this native package's build.
