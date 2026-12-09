import type { DesktopUpdateChannel, DesktopUpdateState } from "@cobyte/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  acceptsLocalTrackSwitchRelease,
  DIRECT_FEED_SWITCH_FLOOR_VERSION,
  isDirectDesktopFeedChannel,
  nothingToMove,
  prepareLocalTrackSwitch,
} from "./updateTrackSwitch.logic";

const STABLE = "0.1.3";

describe("acceptsLocalTrackSwitchRelease", () => {
  it("uses the verified feed channel and release floor for Beta and Internal", () => {
    expect(acceptsLocalTrackSwitchRelease("0.1.4", "beta", "beta", STABLE)).toBe(true);
    expect(acceptsLocalTrackSwitchRelease("0.1.2", "internal", "internal", STABLE)).toBe(false);
    expect(acceptsLocalTrackSwitchRelease("0.1.4", "beta", "internal", STABLE)).toBe(false);
  });

  it("treats latest and stable as the same track", () => {
    expect(acceptsLocalTrackSwitchRelease(STABLE, "latest", "stable", STABLE)).toBe(true);
    expect(acceptsLocalTrackSwitchRelease("0.1.4-beta.1", "stable", "latest", STABLE)).toBe(false);
  });
});

/** Like the desktop app, saving a track re-checks the feed and reports what it offers. */
function fakeBridge(offer: string | null | Error) {
  const saved: DesktopUpdateChannel[] = [];
  const base: DesktopUpdateState = {
    enabled: true,
    status: "up-to-date",
    channel: "beta",
    currentVersion: "0.1.4-beta.1",
    hostArch: "x64",
    appArch: "x64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
  return {
    saved,
    bridge: {
      setUpdateChannel: async (channel: DesktopUpdateChannel) => {
        saved.push(channel);
        if (offer instanceof Error) throw offer;
        return {
          ...base,
          channel,
          status: offer === null ? ("up-to-date" as const) : ("available" as const),
          availableVersion: offer,
        };
      },
    },
  };
}

const prepare = (bridge: ReturnType<typeof fakeBridge>["bridge"], reinstall = true) =>
  prepareLocalTrackSwitch(bridge, { channel: "latest", version: STABLE, reinstall });

describe("prepareLocalTrackSwitch", () => {
  it("installs the checked release or a newer one on the track, never an older one", async () => {
    expect(await prepare(fakeBridge(STABLE).bridge)).toMatchObject({ ok: true });
    // A newer Stable knows every migration the checked one does.
    expect(await prepare(fakeBridge("0.1.4").bridge)).toMatchObject({ ok: true });

    const stale = fakeBridge("0.1.2");
    expect(await prepare(stale.bridge)).toEqual({
      ok: false,
      message: "This app found 0.1.2, which is older than 0.1.3. Try again in a few minutes.",
    });
    // The request carries the selected track so the desktop can verify it before saving.
    expect(stale.saved).toEqual(["latest"]);
  });

  it("reports a track that could not be saved", async () => {
    expect(await prepare(fakeBridge(new Error("feed check failed")).bridge)).toEqual({
      ok: false,
      message: "feed check failed",
    });
  });

  it("only saves the track when this app is already on it", async () => {
    const undo = fakeBridge(null);
    expect(await prepare(undo.bridge, false)).toEqual({ ok: true, local: null });
    expect(undo.saved).toEqual(["latest"]);
  });

  it("supports direct desktop JSON feed switches for Beta without leaking the floor version", async () => {
    expect(isDirectDesktopFeedChannel("beta")).toBe(true);
    expect(isDirectDesktopFeedChannel("internal")).toBe(true);
    expect(isDirectDesktopFeedChannel("latest")).toBe(false);
    expect(isDirectDesktopFeedChannel("stable")).toBe(false);

    const betaReady = fakeBridge("0.2.0-beta.1");
    expect(
      await prepareLocalTrackSwitch(betaReady.bridge, {
        channel: "beta",
        version: DIRECT_FEED_SWITCH_FLOOR_VERSION,
        reinstall: true,
      }),
    ).toMatchObject({ ok: true, local: { channel: "beta", availableVersion: "0.2.0-beta.1" } });

    const internalReady = fakeBridge("0.2.0-internal.20261208.1");
    expect(
      await prepareLocalTrackSwitch(internalReady.bridge, {
        channel: "internal",
        version: DIRECT_FEED_SWITCH_FLOOR_VERSION,
        reinstall: true,
      }),
    ).toMatchObject({
      ok: true,
      local: { channel: "internal", availableVersion: "0.2.0-internal.20261208.1" },
    });

    const betaMissing = fakeBridge(null);
    expect(
      await prepareLocalTrackSwitch(betaMissing.bridge, {
        channel: "beta",
        version: DIRECT_FEED_SWITCH_FLOOR_VERSION,
        reinstall: true,
      }),
    ).toEqual({
      ok: false,
      message: "This app found no compatible build on this track to install.",
    });
  });
});

describe("nothingToMove", () => {
  const skippedRemote = {
    skipped: "its server predates database checks; update it on Beta first",
  };
  const stableSwitch = {
    label: "Stable",
    channel: "latest" as const,
    savedChannel: "latest" as const,
    switchesLocal: false,
    crossesLocal: false,
    rows: [skippedRemote],
    hasTargets: false,
  };

  it("disables a switch that would neither move a machine nor save a track", () => {
    expect(nothingToMove({ ...stableSwitch, channel: "stable" })).toEqual({
      note: null,
      disabledReason: "No machine can switch to Stable now.",
    });
  });

  it("says a switch only saves the track when no machine moves", () => {
    const onlySaves = { note: "No machine can switch to Stable now. This only saves the track." };
    expect(nothingToMove({ ...stableSwitch, savedChannel: "beta" })).toEqual({
      ...onlySaves,
      disabledReason: null,
    });
    // Before the desktop reports its saved track, confirming may still need to save it.
    expect(nothingToMove({ ...stableSwitch, savedChannel: null })).toEqual({
      ...onlySaves,
      disabledReason: null,
    });
    // A desktop host already on the track still gets its saved track changed.
    expect(nothingToMove({ ...stableSwitch, hasTargets: true })).toEqual({
      ...onlySaves,
      disabledReason: null,
    });
    // With its updater off, this app stays on the other track.
    expect(
      nothingToMove({ ...stableSwitch, rows: [], crossesLocal: true, savedChannel: "beta" }),
    ).toEqual({
      ...onlySaves,
      disabledReason: null,
    });
    expect(nothingToMove({ ...stableSwitch, rows: [], savedChannel: "beta" })).toEqual({
      note: "Every connected machine is already on Stable. This only saves the track.",
      disabledReason: null,
    });
  });

  it("stays out of a switch that moves a machine", () => {
    const none = { note: null, disabledReason: null };
    expect(nothingToMove({ ...stableSwitch, switchesLocal: true, crossesLocal: true })).toEqual(
      none,
    );
    expect(nothingToMove({ ...stableSwitch, rows: [skippedRemote, { skipped: null }] })).toEqual(
      none,
    );
  });
});
