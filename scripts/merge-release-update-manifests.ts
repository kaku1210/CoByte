#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Argument, Command, Flag } from "effect/cli";

import { assertPositiveDatabaseMigration, parseUpdateManifest } from "./lib/update-manifest.ts";
import {
  mergePlatformUpdateManifests,
  parsePlatformUpdateManifest,
  serializePlatformUpdateManifest,
  type UpdateManifestPlatform,
} from "./merge-update-manifests.ts";

type ReleaseUpdateManifestPlan =
  | {
      readonly kind: "merge";
      readonly channel: string;
      readonly platform: UpdateManifestPlatform;
      readonly primary: string;
      readonly secondary: string;
      readonly output: string;
    }
  | {
      readonly kind: "normalize";
      readonly channel: string;
      readonly platform: UpdateManifestPlatform;
      readonly source: string;
      readonly output: string;
    };

interface LinuxManifestPair {
  readonly channel: string;
  readonly arm64: string;
  readonly x64: string;
}

function pairArchitectures(
  platformLabel: string,
  arm64: ReadonlyMap<string, string>,
  x64: ReadonlyMap<string, string>,
  options?: {
    readonly allowArm64Only?: boolean | undefined;
    readonly allowX64Only?: boolean | undefined;
    readonly requiredChannels?: ReadonlySet<string> | undefined;
  },
): ReadonlyArray<{
  readonly channel: string;
  readonly arm64: string | undefined;
  readonly x64: string | undefined;
}> {
  const ownChannels = new Set([...arm64.keys(), ...x64.keys()]);
  if (ownChannels.size === 0) {
    throw new Error(
      `Incomplete ${platformLabel} updater manifests: no architecture manifests found.`,
    );
  }
  const channels = new Set([...ownChannels, ...(options?.requiredChannels ?? [])]);
  return [...channels].toSorted().map((channel) => {
    const arm64Manifest = arm64.get(channel);
    const x64Manifest = x64.get(channel);
    if (arm64Manifest === undefined && !options?.allowX64Only) {
      throw new Error(
        `Incomplete ${platformLabel} updater manifests: ${channel} is missing its arm64 manifest.`,
      );
    }
    if (x64Manifest === undefined && !options?.allowArm64Only) {
      throw new Error(
        `Incomplete ${platformLabel} updater manifests: ${channel} is missing its x64 manifest.`,
      );
    }
    return { channel, arm64: arm64Manifest, x64: x64Manifest };
  });
}

function planReleaseUpdateManifestMerges(
  fileNames: ReadonlyArray<string>,
  options?: {
    readonly allowMacArm64Only?: boolean;
    readonly allowWinX64Only?: boolean;
  },
): {
  readonly plans: ReadonlyArray<ReleaseUpdateManifestPlan>;
  readonly linuxPairs: ReadonlyArray<LinuxManifestPair>;
} {
  const macArm64 = new Map<string, string>();
  const macX64 = new Map<string, string>();
  const winArm64 = new Map<string, string>();
  const winX64 = new Map<string, string>();
  const linuxArm64 = new Map<string, string>();
  const linuxX64 = new Map<string, string>();

  for (const fileName of fileNames) {
    if (fileName.startsWith("builder-debug")) continue;

    const macArm64Match = /^(.+)-mac\.yml$/u.exec(fileName);
    if (macArm64Match?.[1] !== undefined) {
      macArm64.set(macArm64Match[1], fileName);
      continue;
    }
    const macX64Match = /^(.+)-mac-x64\.yml$/u.exec(fileName);
    if (macX64Match?.[1] !== undefined) {
      macX64.set(macX64Match[1], fileName);
      continue;
    }
    const winMatch = /^(.+)-win-(arm64|x64)\.yml$/u.exec(fileName);
    if (winMatch?.[1] !== undefined) {
      (winMatch[2] === "arm64" ? winArm64 : winX64).set(winMatch[1], fileName);
      continue;
    }
    const linuxArm64Match = /^(.+)-linux-arm64\.yml$/u.exec(fileName);
    if (linuxArm64Match?.[1] !== undefined) {
      linuxArm64.set(linuxArm64Match[1], fileName);
      continue;
    }
    const linuxX64Match = /^(.+)-linux(?:-x64)?\.yml$/u.exec(fileName);
    if (linuxX64Match?.[1] !== undefined) {
      const existing = linuxX64.get(linuxX64Match[1]);
      if (existing !== undefined) {
        throw new Error(
          `Duplicate Linux x64 updater manifest for channel ${linuxX64Match[1]}: ${existing} and ${fileName}.`,
        );
      }
      linuxX64.set(linuxX64Match[1], fileName);
    }
  }

  // macOS arm64 keeps `<channel>-mac.yml`; Windows writes `<channel>.yml`;
  // Linux keeps separate `<channel>-linux.yml` (x64) and `<channel>-linux-arm64.yml` (arm64).
  // `allowMacArm64Only` permits standalone arm64 macOS manifests, and
  // `allowWinX64Only` normalizes standalone `<channel>-win-x64.yml` to `<channel>.yml`.
  const requiredChannels = new Set(
    [macArm64, macX64, winArm64, winX64, linuxArm64, linuxX64].flatMap((map) => [...map.keys()]),
  );
  const macPairs = pairArchitectures("macOS", macArm64, macX64, {
    requiredChannels,
    allowArm64Only: options?.allowMacArm64Only,
  });
  const macPlans: ReleaseUpdateManifestPlan[] = [];
  for (const { channel, arm64, x64 } of macPairs) {
    if (arm64 !== undefined && x64 !== undefined) {
      macPlans.push({
        kind: "merge",
        channel,
        platform: "mac",
        primary: arm64,
        secondary: x64,
        output: arm64,
      });
    } else if (arm64 !== undefined) {
      macPlans.push({
        kind: "normalize",
        channel,
        platform: "mac",
        source: arm64,
        output: arm64,
      });
    }
  }
  const winPairs = pairArchitectures("Windows", winArm64, winX64, {
    requiredChannels,
    allowX64Only: options?.allowWinX64Only,
  });
  const winPlans: ReleaseUpdateManifestPlan[] = winPairs.map(
    ({ channel, arm64, x64 }): ReleaseUpdateManifestPlan =>
      arm64 === undefined
        ? {
            kind: "normalize",
            channel,
            platform: "win",
            source: x64!,
            output: `${channel}.yml`,
          }
        : {
            kind: "merge",
            channel,
            platform: "win",
            primary: x64!,
            secondary: arm64,
            output: `${channel}.yml`,
          },
  );
  const linuxPairs: LinuxManifestPair[] = pairArchitectures("Linux", linuxArm64, linuxX64, {
    requiredChannels,
  }).map(({ channel, arm64, x64 }) => ({
    channel,
    arm64: arm64!,
    x64: x64!,
  }));

  return { plans: [...macPlans, ...winPlans], linuxPairs };
}

export const mergeReleaseUpdateManifestFiles = Effect.fn("mergeReleaseUpdateManifestFiles")(
  function* (
    releaseAssetsDirArg: string,
    options?: {
      readonly allowMacArm64Only?: boolean;
      readonly allowWinX64Only?: boolean;
      readonly requireDatabaseMigration?: boolean;
    },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const releaseAssetsDir = path.resolve(releaseAssetsDirArg);
    const fileNames = yield* fs.readDirectory(releaseAssetsDir);
    const { plans, linuxPairs } = planReleaseUpdateManifestMerges(fileNames, options);
    const requireDatabaseMigration = options?.requireDatabaseMigration === true;

    const channelMigrations = new Map<
      string,
      { readonly value: number | undefined; readonly source: string }
    >();
    const assertConsistentChannelMigration = (
      channel: string,
      databaseMigration: number | undefined,
      source: string,
    ) => {
      const previous = channelMigrations.get(channel);
      if (previous !== undefined && previous.value !== databaseMigration) {
        throw new Error(
          `Cannot merge ${channel} updater manifests with conflicting 'databaseMigration' values (${String(previous.value)} in ${previous.source} vs ${String(databaseMigration)} in ${source}).`,
        );
      }
      if (previous === undefined) {
        channelMigrations.set(channel, { value: databaseMigration, source });
      }
    };

    // Phase 1: parse and validate every macOS, Windows, and Linux manifest in memory
    // BEFORE writing or deleting any merged output on disk.
    const preparedWrites = yield* Effect.forEach(plans, (plan) => {
      if (plan.kind === "normalize") {
        const source = path.join(releaseAssetsDir, plan.source);
        const output = path.join(releaseAssetsDir, plan.output);
        return fs.readFileString(source).pipe(
          Effect.map((raw) => {
            const manifest = parsePlatformUpdateManifest(plan.platform, raw, source);
            if (requireDatabaseMigration) {
              assertPositiveDatabaseMigration(
                manifest,
                plan.platform === "mac" ? "macOS" : "Windows",
                source,
              );
            }
            assertConsistentChannelMigration(plan.channel, manifest.databaseMigration, source);
            return {
              output,
              serialized: serializePlatformUpdateManifest(plan.platform, manifest),
              sourcesToRemove: source === output ? [] : [source],
            };
          }),
        );
      }
      const primary = path.join(releaseAssetsDir, plan.primary);
      const secondary = path.join(releaseAssetsDir, plan.secondary);
      const output = path.join(releaseAssetsDir, plan.output);
      return Effect.all([fs.readFileString(primary), fs.readFileString(secondary)]).pipe(
        Effect.map(([primaryRaw, secondaryRaw]) => {
          const primaryManifest = parsePlatformUpdateManifest(plan.platform, primaryRaw, primary);
          const secondaryManifest = parsePlatformUpdateManifest(
            plan.platform,
            secondaryRaw,
            secondary,
          );
          const merged = mergePlatformUpdateManifests(
            plan.platform,
            primaryManifest,
            secondaryManifest,
            { requireDatabaseMigration },
          );
          assertConsistentChannelMigration(
            plan.channel,
            merged.databaseMigration,
            `${primary} + ${secondary}`,
          );
          return {
            output,
            serialized: serializePlatformUpdateManifest(plan.platform, merged),
            sourcesToRemove: [primary, secondary].filter((source) => source !== output),
          };
        }),
      );
    });

    yield* Effect.forEach(
      linuxPairs,
      ({ channel, arm64, x64 }) => {
        const x64Path = path.join(releaseAssetsDir, x64);
        const arm64Path = path.join(releaseAssetsDir, arm64);
        return Effect.all([fs.readFileString(x64Path), fs.readFileString(arm64Path)]).pipe(
          Effect.map(([x64Raw, arm64Raw]) => {
            const x64Manifest = parseUpdateManifest(x64Raw, x64Path, "Linux");
            const arm64Manifest = parseUpdateManifest(arm64Raw, arm64Path, "Linux");
            if (requireDatabaseMigration) {
              assertPositiveDatabaseMigration(x64Manifest, "Linux", x64Path);
              assertPositiveDatabaseMigration(arm64Manifest, "Linux", arm64Path);
            }
            if (x64Manifest.databaseMigration !== arm64Manifest.databaseMigration) {
              throw new Error(
                `Cannot merge Linux update manifests with conflicting 'databaseMigration' values (${String(x64Manifest.databaseMigration)} vs ${String(arm64Manifest.databaseMigration)}).`,
              );
            }
            assertConsistentChannelMigration(channel, x64Manifest.databaseMigration, x64Path);
          }),
        );
      },
      { discard: true },
    );

    // Phase 2: write merged/normalized outputs and remove superseded source manifests.
    yield* Effect.forEach(
      preparedWrites,
      (prepared) =>
        fs.writeFileString(prepared.output, prepared.serialized).pipe(
          Effect.andThen(
            Effect.forEach(prepared.sourcesToRemove, (source) => fs.remove(source), {
              discard: true,
            }),
          ),
        ),
      { discard: true },
    );
  },
);

export const mergeReleaseUpdateManifestsCommand = Command.make(
  "merge-release-update-manifests",
  {
    releaseAssetsDir: Argument.String("release-assets-dir").pipe(
      Argument.withDescription("Directory containing every desktop release artifact."),
    ),
    allowMacArm64Only: Flag.Boolean("allow-mac-arm64-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Allow macOS arm64-only releases without a paired legacy Intel (x64) manifest.",
      ),
    ),
    allowWinX64Only: Flag.Boolean("allow-win-x64-only").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Allow Windows x64-only releases by normalizing <channel>-win-x64.yml to <channel>.yml.",
      ),
    ),
    requireDatabaseMigration: Flag.Boolean("require-database-migration").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Require every input and merged updater manifest to declare a positive integer databaseMigration.",
      ),
    ),
  },
  ({ releaseAssetsDir, allowMacArm64Only, allowWinX64Only, requireDatabaseMigration }) =>
    mergeReleaseUpdateManifestFiles(releaseAssetsDir, {
      allowMacArm64Only,
      allowWinX64Only,
      requireDatabaseMigration,
    }),
).pipe(
  Command.withDescription("Require and merge complete arm64/x64 desktop updater manifest pairs."),
);

if (import.meta.main) {
  Command.run(mergeReleaseUpdateManifestsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
