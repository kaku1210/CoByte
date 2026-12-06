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

## 3. Phase 0 Closure & Phase 1 Handoff

- **Merged to `develop`**: `8b5be42d` (`feat(ios): add Phase 0 native SwiftPM foundation and CI workflow`) and `7db7a7fe` (`docs(ios): mark Phase 0 SwiftPM acceptance tasks complete`).
- **CI verification on `develop`**: `iOS SwiftPM` [run #47663848321](https://github.com/kaku1210/CoByte/actions/runs/47663848321) (`macos-latest`, Swift 6.3.3 / Xcode 26.6, build + 7/7 tests PASS) and full `CI` [run #47663848346](https://github.com/kaku1210/CoByte/actions/runs/47663848346) PASS.
- **Next phase handoff**: Phase 0 is complete and the temporary `feat/ios-phase0` worktree can be removed. Start Phase 1 in a fresh worktree branched from `origin/develop` following `openspec/changes/cobyte-remote-connectivity-and-push/` (Track 0 golden vectors -> Track 1 replacing the Phase 0 placeholder AAD in `ios/Sources/CoByteCore/Crypto/Envelope.swift` with `packages/surface-bridge/src/remote.ts`'s `cobyte.pair.v1` / `cobyte.req.v1` / `cobyte.reply.v1` + 64B IEEE P1363 ECDSA-P256 PoP and adding `RelayClientConnector`).
