# CoByte release and signing runbook

## Select the release source

- [ ] Get maintainer approval for the release, tag, and publishing scope. Use a clean, verified commit on the approved release branch. Record the commit SHA, version, and channel. The tag is `v<version>`.
- [ ] Run `vp run check:changed`, `vp lint --quiet`, `vp run knip:check`, `node scripts/check-zero-telemetry.ts`, and `node scripts/check-seams.ts --base develop`. Review the results before cutting the tag.
- [ ] Rehearse through the workflow's manual `preview` channel to create a draft. A stable tag triggers publication, and a manual stable dispatch selects the latest published nightly's commit. Confirm the actual source SHA in preflight. Review the [release workflow](../../.github/workflows/release.yml) and [desktop build workflow](../../.github/workflows/release-desktop.yml) together.

## Windows Authenticode signing

### Azure Artifact Signing

- [ ] Follow [Microsoft's Artifact Signing setup](https://learn.microsoft.com/azure/artifact-signing/) for account creation, identity validation, and a Public Trust certificate profile. Grant the release application's service principal the Artifact Signing Certificate Profile Signer role on the appropriate scope.
- [ ] Set `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME` in GitHub Actions. The existing workflow passes these to the builder. Use the certificate profile's verified publisher name so updater verification matches the signed installer. Restrict access to signing credentials and rotate the client secret before expiry.
- [ ] Use the native Trusted Signing integration on Windows or the workflow's pinned jsign setup for cross-builds. Verify final NSIS installers and the installed `CoByte.exe` with `signtool verify /pa /all /v /tw <file>`. Check the publisher, trust chain, and timestamp on a Windows machine.

### SignPath Foundation onboarding

- [ ] Apply through [SignPath Foundation](https://signpath.org/). After acceptance, configure the project, artifact configuration, release signing policy, and approvers. Bind the integration to the official repository and protected release workflow using [SignPath's GitHub integration](https://docs.signpath.io/trusted-build-systems/github).
- [ ] Add and validate a SignPath-specific CI integration before selecting this provider for a production release. The current Windows workflow uses Azure. In a signing rehearsal, verify that the pipeline signs the app executables before assembling NSIS and signs the resulting installer. Publish the returned signed binaries and generate the blockmaps and updater metadata from their final bytes. Apply the same Authenticode and updater checks as for Azure.

## macOS Developer ID and notarization

- [ ] Obtain a Developer ID Application certificate and export its private key with the certificate as a password-protected P12. Set the base64 P12 as `CSC_LINK` and its password as `CSC_KEY_PASSWORD`. Configure `APPLE_API_KEY` (App Store Connect P8 contents), `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER` for notarization. Set the `APPLE_TEAM_ID` Actions variable and the base64 `MACOS_PROVISIONING_PROFILE` secret for the desktop passkey entitlements. Match the Team ID, application identifier, and associated domains to the release configuration. [Apple Developer ID](https://developer.apple.com/developer-id/) · [Apple notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution/)
- [ ] Build the primary Apple Silicon target with `vp run dist:desktop:dmg:arm64` and the Intel target with `vp run dist:desktop:dmg:x64` in separate output directories when building locally. Use the same release version for both. The builder rejects `universal` and checks packaged resources and thin Mach-O files. Check the mounted apps with `lipo -archs <app-executable>` and expect `arm64` or `x86_64` respectively.
- [ ] Check each app from its final DMG with `codesign --verify --deep --strict <app>`, `xcrun stapler validate <app>`, and `spctl --assess --type execute --verbose <app>`. Confirm notarization acceptance for any macOS CLI archive too. Test installation, launch, and update on each supported architecture.
- [ ] The tagged workflow currently builds both architectures and requires their updater manifests. An arm64-only release requires an explicit policy decision and a matching workflow change to omit the Intel job and invoke the merge script with `--allow-mac-arm64-only`. The PR preview already distributes one arm64 DMG through the rolling `desktop-preview` prerelease without an updater feed.

## GitHub Releases

- [ ] Check the workflow's uploaded assets against the approved tag and architecture set. Stable and nightly updater releases need each platform's installers, updater ZIPs where emitted, and matching blockmaps and manifests. Run `node scripts/merge-release-update-manifests.ts release-assets` on the freshly collected per-architecture inputs when rehearsing the publish job. The merger requires the macOS pair by default and always requires the Windows pair.
- [ ] Verify the `production` GitHub environment and npm trusted publisher for `cobyte` are configured for `release.yml` before enabling npm publication.
- [ ] Verify manifest version, referenced filenames, sizes, and SHA-512 against the exact bytes in staging. Record SHA-256 checksums for installers. Any change to signed bytes requires regenerating updater metadata and checksums before publishing.
- [ ] Approve the release only after reviewing the desktop job results and verifying downloads in staging. Confirm the tag SHA, publication channel, updater feed, release notes, and public download links. Test upgrading from the previous supported build and preserve its release assets for recovery.

## Windows Quick Local Update

- [ ] Use a clean, committed source and confirm there is no active `.desktop-build.lock`. Follow the Windows environment setup in [AGENTS.md](../../AGENTS.md#8-desktop-packaging-runbook-windows--macos-per-arch).
- [ ] Run `node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --output-dir release`. Confirm the resulting installer, blockmap, and `release/local-package.json` refer to the intended build. Check that the lock is gone and the working tree is clean.
- [ ] Run `node scripts/notify-local-update.ts` to refresh the running client's Quick Local Update entry. Have the developer initiate the install and relaunch from CoByte, then check the reported version and source commit. Keep Quick Local Update artifacts in the local release directory.
