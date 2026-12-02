# CoByte iOS Native Shell (`mobile-shell/`)

Thin Capacitor shell (`dev.cobyte.mobile`, URL scheme `cobyte://`) that bundles the static `apps/remote/dist` output and adds the native-only capabilities listed in section 5.3 of [10-remote-client-and-relay-architecture.md](./10-remote-client-and-relay-architecture.md). It sits outside `apps/*` and `pnpm-workspace.yaml`, with its own `package.json` and lockfile, so the root lockfile and desktop packaging never see it.

## Architecture

```text
apps/remote/dist ──sync-web-assets──▶ mobile-shell/www (+ asset-manifest.json, SHA-256 per file + rootDigest)
                                          │ npx cap sync ios
                                          ▼
                       ios/App/App/public  ◀── verified at launch by AssetIntegrity (Info.plist pins rootDigest)
```

- **Static bundle lock**: `capacitor.config.ts` never sets `server.url` and the shell has no live-update dependency. At build time `scripts/sync-web-assets.ts` writes `asset-manifest.json`; `configure-ios.rb` pins its `rootDigest` into `Info.plist` (`CoByteAssetRootDigest`). `CoByteViewController` re-hashes every bundled file before the web view loads and shows a blocking error on any mismatch. Core frontend code can only change by shipping a new build.
- **Bridge layer** (`src/`): `nativePlugins.ts` declares the three Capacitor plugins; `surface.ts` maps `@cobyte/surface-bridge` events (`surface.widget`, `surface.liveStatus`, `surface.push`, `surface.notify`) onto native slots and offers `registerDevicePush`, `signWithDeviceKey` and `confirmWithBiometrics`; `lifecycle.ts` is the four-state machine (section 6.1) that enters `BACKGROUND_SLEEP` on `appStateChange` (no timers, no polling) and issues one `hb` on resume. `types.ts` mirrors the surface-bridge types because the shell is not a workspace member; the package itself is only read, never changed.
- **Native plugins** (`ios-templates/App`): `CoByteSecureKey` (Secure Enclave P-256 PoP key, simulator Keychain fallback, `LocalAuthentication` gate), `CoByteNotifications` (APNs registration, `COBYTE_APPROVAL` category with Approve/Reject and a `UNTextInputNotificationAction` reply; replies persist to the App Group until the web layer consumes them), `CoByteSurface` (widget slots, one Live Activity template, share inbox).
- **Extensions** (generic data slots only, no plugin business logic): `CoByteWidget` with three WidgetKit slots (`statusSummary`, `pendingApprovals`, `quickActions`) plus the ActivityKit progress capsule and Dynamic Island; `CoByteShare` receives text, URL and images into the App Group inbox and opens the app. Shared code is in `ios-templates/Shared`; the App Group is `group.dev.cobyte.mobile`.
- **Zero telemetry**: no Firebase, Sentry, Clerk, Expo, React Native or live-update packages (enforced by `src/surface.test.ts`). The workflow sets `CAPACITOR_TELEMETRY=false`.

The Xcode project is generated, not committed: `npx cap add ios` creates it and `scripts/configure-ios.rb` (xcodeproj gem, ships with CocoaPods) overlays the templates, adds the two extension targets, entitlements, URL scheme, Live Activity and Face ID keys, and the pinned digest.

## Local checks (Windows or macOS)

```sh
cd mobile-shell
npm ci
npm run check            # tsc --noEmit + node:test (manifest, lifecycle, bridge, policy)
npm run assets:sync      # needs apps/remote/dist from `vp run --filter @cobyte/remote build`
npm run assets:verify
```

## First TestFlight build

### One-time Apple setup

1. Register App IDs `dev.cobyte.mobile`, `dev.cobyte.mobile.widget`, `dev.cobyte.mobile.share`; enable Push Notifications on the app ID and App Groups on all three, using group `group.dev.cobyte.mobile`.
2. Create an Apple Distribution certificate and export it as `.p12`.
3. Create three App Store provisioning profiles, one per App ID.
4. Create the App Store Connect record for `dev.cobyte.mobile` and an App Store Connect API key (App Manager role).
5. For release builds change `aps-environment` in `ios-templates/App/App.entitlements` to `production`.

### GitHub secrets

| Secret                                                                            | Content                                     |
| --------------------------------------------------------------------------------- | ------------------------------------------- |
| `APPLE_TEAM_ID`                                                                   | 10-character team ID                        |
| `IOS_CERT_P12_BASE64`, `IOS_CERT_PASSWORD`                                        | `base64 -i cert.p12` and its password       |
| `IOS_PROFILE_APP_BASE64`, `IOS_PROFILE_WIDGET_BASE64`, `IOS_PROFILE_SHARE_BASE64` | `base64 -i <profile>.mobileprovision`       |
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8_BASE64`                                | App Store Connect API key (only for upload) |

### Run

The `pull_request` path runs the Linux `shell-checks` job only; the macOS work is manual so PR validation never waits on macOS runner capacity.

- **Mobile iOS Shell → Run workflow** (`workflow_dispatch`): builds `apps/remote`, locks the assets, generates the iOS project and verifies an unsigned `xcodebuild archive`. The `runner` input selects the GitHub-hosted macOS runner (`macos-latest` by default; pass `macos-15` or one of your own registered labels to pin it), and `XCODE_APP` pins a specific `/Applications/Xcode*.app` (empty uses the runner's `xcode-select` default).
- **Release mobile iOS → Run workflow** (`workflow_dispatch`, main only): with all signing secrets set, imports the certificate and profiles, archives, exports the signed IPA and uploads the `cobyte-ios-release` artifact. Re-run with `upload_testflight = true` to push the IPA with `altool`; install through TestFlight once App Store Connect finishes processing.

Signing follows the shared macOS build hub contract: a distribution `.p12` plus App Store Connect `.p8` key. The team `L9NF344PND` belongs to t3codeplus; publishing CoByte under your own team requires requesting Distribution and TestFlight profiles for the three `dev.cobyte.*` bundle IDs on that team.

### Manual build on a Mac

```sh
vp run --filter @cobyte/remote build
cd mobile-shell && npm ci && npm run assets:sync
npx cap add ios && npx cap sync ios
ruby scripts/configure-ios.rb <TEAM_ID>
open ios/App/App.xcworkspace   # select the App scheme, sign, Archive
```

## Known limits

- The Swift templates and `configure-ios.rb` have not been compiled or run yet; the first macOS run may need small fixes.
- Opening the host app from the Share Extension via the responder chain is restricted on recent iOS versions; the inbox is also drained when the app returns to the foreground.
- Push payload decryption through a Notification Service Extension is not included yet; the current build handles plain APNs payloads and quick replies only.
- The shell does not reconfigure `apps/remote`; the remote client must adopt the `src/` bridge in a follow-up.
