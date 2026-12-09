# iOS Ecosystem Extensions and Automated Native TestFlight CI

## Purpose

Specify Apple ecosystem integrations (ActivityKit Live Activities, WidgetKit, Share Extension, iPad `NavigationSplitView`) and automated GitHub Actions pipelines for building, testing, and shipping the native `ios/XcodeApp` project to TestFlight via XcodeGen and SwiftPM.

## ADDED Requirements

### Requirement: ActivityKit Live Activity for Dynamic Island and Lock Screen

The native iOS app SHALL implement an ActivityKit Live Activity target displaying active turn progress, agent/model label, current phase/step status, and pending approval badge across Dynamic Island (compact, minimal, and expanded presentations) and the Lock Screen, using only sanitized non-secret status metadata.

#### Scenario: Running agent turn updates Dynamic Island and highlights pending approval

- **WHEN** an active turn is running while the user switches away from CoByte or locks the iPhone
- **THEN** the Live Activity shows the thread title, running step state, and elapsed time on Dynamic Island and Lock Screen, and switches to an attention state if an approval card becomes pending

#### Scenario: Turn completes or fails and closes Live Activity cleanly

- **WHEN** the tracked turn transitions to completed, cancelled, or failed
- **THEN** the Live Activity displays the terminal outcome briefly and ends cleanly without leaving stale activities pinned to the Lock Screen

### Requirement: WidgetKit Home Screen and Lock Screen widgets

The native iOS app SHALL include a `CoByteWidgets` WidgetKit extension providing Small and Medium widgets that read sanitized state from the shared App Group container to show active host connectivity, pending approval count, and recent active threads with deep-link entry into the corresponding thread. Widgets MUST NOT expose plaintext secrets or sensitive prompt contents.

#### Scenario: Tapping a pending approval widget deep-links into the thread

- **WHEN** the user taps a thread or pending-approval entry on a `CoByteWidgets` Home Screen or Lock Screen widget
- **THEN** iOS opens CoByte directly to the corresponding host and thread with the Pending Decision Tray focused

### Requirement: iOS Share Extension for encrypted intake

The native iOS app SHALL include a `CoByteShareExtension` target accepting shared URLs, text snippets, images, and files from the system Share Sheet, allowing the user to select a target paired host and thread (or new thread) and enqueue the shared content through the encrypted `PersistentOutbox` and 64 KB `media.upload` pipeline.

#### Scenario: User shares a screenshot and URL from Safari into an active thread

- **WHEN** the user invokes the iOS Share Sheet on a web URL or screenshot, selects CoByte, chooses a paired host and thread, and confirms
- **THEN** `CoByteShareExtension` writes the encrypted upload/command job into the shared App Group `PersistentOutbox` so the main app or background session dispatches it idempotently over E2EE

### Requirement: iPad NavigationSplitView adaptive layout

`ios/XcodeApp/project.yml` SHALL configure `TARGETED_DEVICE_FAMILY: "1,2"`, and `CoByteUI` SHALL render an adaptive `NavigationSplitView` on regular horizontal size classes (iPad) displaying the Project/Worktree/Thread sidebar alongside the L1 Message Stream/Super Composer and a docked or side-by-side Workbench/Terminal inspector with hardware keyboard shortcuts.

#### Scenario: App launches on iPad in landscape orientation

- **WHEN** CoByte runs on an iPad with `horizontalSizeClass == .regular`
- **THEN** the interface presents a multi-column `NavigationSplitView` rather than forcing single-column iPhone stack navigation, while preserving compact four-layer presentation when resized to Slide Over or narrow Split View

### Requirement: Automated native XcodeGen, SwiftPM, and TestFlight CI pipeline

`.github/workflows/` SHALL provide automated macOS CI workflows for the native `ios/XcodeApp` project:

1. An unsigned PR/push verification workflow that builds the isolated `apps/web` `ios-embed` assets, runs `swift test --package-path ios`, generates `CoByte.xcodeproj` via `xcodegen generate`, and verifies an unsigned `xcodebuild build` for `generic/platform=iOS Simulator` across all native targets (`CoByte`, `CoByteNotificationService`, `CoByteWidgets`, `CoByteShareExtension`).
2. A manual `workflow_dispatch` signed TestFlight release workflow on `main` that builds the verified `ios-embed` bundle, generates the native Xcode project via XcodeGen, signs all native targets with configured Apple certificates and provisioning profiles, archives/exports the IPA, and uploads to TestFlight without invoking legacy Capacitor `mobile-shell/`.

#### Scenario: Pull request touching ios/ or apps/web/src/ios-embed/ passes native build gate

- **WHEN** a pull request modifies files under `ios/` or `apps/web/src/ios-embed/`
- **THEN** the native iOS CI workflow builds the `ios-embed` bundle, runs `swift test --package-path ios`, runs `xcodegen generate`, and completes an unsigned `xcodebuild` check across all native targets with zero signing secrets required

#### Scenario: Maintainer dispatches signed TestFlight release from main

- **WHEN** a maintainer triggers the native iOS TestFlight release workflow on `main` with valid App Store Connect and signing secrets configured
- **THEN** the workflow builds the verified `ios-embed` assets, archives `ios/XcodeApp`, signs the main app and all extensions, exports the IPA, and uploads the build to TestFlight
