## Why

Establish an Apple-native client build and test boundary for CoByte before
introducing a live transport, plugin rendering, or chat UI.

## What Changes

- Add a top-level SwiftPM package for iOS 17 and macOS 14 with `CoByteCore`,
  `CoByteUI`, `CoBytePluginUI`, `CoByteApp`, and `CoByteCoreTests`.
- Define the request envelope and local frame codec. Use CryptoKit for P-256
  proof of possession, HKDF-SHA256, and AES-256-GCM with request metadata as AAD.
- Add in-memory golden vectors and error-path tests for the native core.

## Capabilities

### New Capabilities

- `native-ios-foundation` covers the standalone build, request crypto primitives,
  and local frame encoding.

## Scope and Non-Goals

All changes live under `ios/`, `.github/workflows/ios-swiftpm.yml`, and this
OpenSpec change directory. Work on `apps/mobile`, the Capacitor mainline, APNs
server-side integration, and Phase 1 chat UI details is out of scope. This phase
also excludes gateway connectivity, pairing, key storage, replay prevention, and
iOS distribution.

## Design and Compatibility

SwiftPM owns the native build graph. The executable depends on the SwiftUI root
view. The core and reserved plugin UI targets build independently.

The request envelope uses a 16-byte UUID for its request nonce. AES-GCM uses its
own random IV. The request metadata has an explicit byte encoding for signing
and AAD. The frame codec prefixes a complete payload with a request or reply tag.
The existing remote gateway interprets these tags using its own field layouts
and a 12-byte request nonce. A future gateway adapter must define and verify
wire compatibility before a native client connects.

## Acceptance Criteria

- `swift build --package-path ios` and `swift test --package-path ios` pass on
  a supported Apple toolchain.
- The golden request envelope and reply frame round-trip with fixed bytes.
  The tests cover unknown tags, failed signature verification, and failed AEAD
  authentication, along with the HKDF-SHA256 reference output.
- The manifest declares zero external package dependencies. Swift sources
  import zero commercial telemetry SDKs and use CryptoKit for all cryptography.
