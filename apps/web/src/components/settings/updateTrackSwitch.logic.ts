import { thrownErrorMessage } from "@cobyte/client-runtime/errors";
import {
  type DesktopBridge,
  type DesktopUpdateChannel,
  type DesktopUpdateState,
  desktopUpdaterChannel,
} from "@cobyte/contracts";
import { acceptsTrackSwitchRelease } from "@cobyte/shared/cliRelease";
import { compareSemverVersions } from "@cobyte/shared/semver";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

type TrackSwitchBridge = Pick<DesktopBridge, "setUpdateChannel">;

/** Floor version used when switching directly against a desktop JSON feed (Beta/Internal) without npm lookup. */
export const DIRECT_FEED_SWITCH_FLOOR_VERSION = "0.0.0";

/** Beta and Internal desktop tracks resolve directly from their desktop JSON feed rather than npm dist-tags. */
export function isDirectDesktopFeedChannel(channel: DesktopUpdateChannel): boolean {
  const normalized = desktopUpdaterChannel(channel);
  return normalized === "beta" || normalized === "internal";
}

/** The desktop validates the manifest's channel for feeds that carry it explicitly. */
export function acceptsLocalTrackSwitchRelease(
  found: string,
  offeredChannel: DesktopUpdateChannel,
  targetChannel: DesktopUpdateChannel,
  minimumVersion: string,
): boolean {
  const channel = desktopUpdaterChannel(targetChannel);
  if (desktopUpdaterChannel(offeredChannel) !== channel) return false;
  return channel === "beta" || channel === "internal"
    ? compareSemverVersions(found, minimumVersion) >= 0
    : acceptsTrackSwitchRelease(found, channel, minimumVersion);
}

/** Requests a verified switch, or saves the running build's track when no reinstall is needed. */
export async function prepareLocalTrackSwitch(
  bridge: TrackSwitchBridge,
  input: {
    readonly channel: DesktopUpdateChannel;
    readonly version: string;
    readonly reinstall: boolean;
  },
): Promise<
  | { readonly ok: true; readonly local: DesktopUpdateState | null }
  | { readonly ok: false; readonly message: string }
> {
  let local: DesktopUpdateState;
  try {
    // A build on another track re-checks the feed, older releases allowed down to the checked one.
    local = await bridge.setUpdateChannel(
      input.channel,
      input.reinstall ? input.version : undefined,
    );
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : m(msg("The update track did not change.")),
    };
  }
  if (!input.reinstall) return { ok: true, local: null };
  const found = local.downloadedVersion ?? local.availableVersion;
  if (
    (local.status === "available" || local.status === "downloaded") &&
    found !== null &&
    acceptsLocalTrackSwitchRelease(found, local.channel, input.channel, input.version)
  ) {
    return { ok: true, local };
  }
  return {
    ok: false,
    message:
      found !== null
        ? m(
            msg(
              "This app found {found}, which is older than {version}. Try again in a few minutes.",
              { found, version: input.version },
            ),
          )
        : (local.message ??
          (input.version === DIRECT_FEED_SWITCH_FLOOR_VERSION
            ? m(msg("This app found no compatible build on this track to install."))
            : m(
                msg("This app found no build of {version} to install.", { version: input.version }),
              ))),
  };
}

/** When no machine moves, confirming only saves the track; when that track is already saved too,
 * confirming would do nothing. Track-only hosts are not rows but still get a request. */
export function nothingToMove(
  input: {
    readonly label: string;
    readonly channel: DesktopUpdateChannel;
    // Null until the desktop reports it; an unknown track may still need saving.
    readonly savedChannel: DesktopUpdateChannel | null;
    readonly switchesLocal: boolean;
    readonly crossesLocal: boolean;
    readonly rows: ReadonlyArray<{ readonly skipped: string | null }>;
    readonly hasTargets: boolean;
  },
  resolve: MessageResolver = m,
): { readonly note: string | null; readonly disabledReason: string | null } {
  if (input.switchesLocal || input.rows.some((row) => row.skipped === null)) {
    return { note: null, disabledReason: null };
  }
  const label = input.label;
  const allOnTrack = input.rows.length === 0 && !input.crossesLocal;
  if (
    !input.hasTargets &&
    input.savedChannel !== null &&
    desktopUpdaterChannel(input.savedChannel) === desktopUpdaterChannel(input.channel)
  ) {
    return {
      note: null,
      disabledReason: allOnTrack
        ? resolve(msg("Every connected machine is already on {label}.", { label }))
        : resolve(msg("No machine can switch to {label} now.", { label })),
    };
  }
  return {
    note: allOnTrack
      ? resolve(
          msg("Every connected machine is already on {label}. This only saves the track.", {
            label,
          }),
        )
      : resolve(msg("No machine can switch to {label} now. This only saves the track.", { label })),
    disabledReason: null,
  };
}
