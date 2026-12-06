## 1. Package and primitives

- [x] 1.1 Define the SwiftPM platforms, four native targets, and core test target.
- [x] 1.2 Implement the request envelope and CryptoKit proof, key derivation, and AEAD.
- [x] 1.3 Implement the request and reply frame codec.
- [x] 1.4 Add offline golden vectors and failure cases.
- [x] 1.5 Document setup and the Phase 0 boundary.

## 2. Acceptance

- [x] 2.1 Run `swift build --package-path ios` on a supported Mac (verified on GitHub Actions `macos-latest`, Apple Swift 6.3.3 / Xcode 26.6, run 47657392507).
- [x] 2.2 Run `swift test --package-path ios` on a supported Mac (verified on GitHub Actions `macos-latest`, 7/7 tests passed, run 47657392507).
- [x] 2.3 Audit the manifest and imports for third-party packages, commercial telemetry, and non-CryptoKit cryptography.
