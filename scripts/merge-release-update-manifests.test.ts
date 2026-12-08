import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { mergeReleaseUpdateManifestFiles } from "./merge-release-update-manifests.ts";

const manifest = (fileName: string, databaseMigration?: number) => `version: 1.2.3
files:
  - url: ${fileName}
    sha512: ${fileName}-sha
    size: 123${databaseMigration === undefined ? "" : `\ndatabaseMigration: ${databaseMigration}`}
releaseDate: '2026-10-22T00:00:00.000Z'
`;

it.layer(NodeServices.layer)("merge release update manifests", (it) => {
  it.effect("merges complete macOS, Windows, and Linux architecture pairs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const releaseAssetsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "merge-release-update-manifests-",
      });
      const fixtures = {
        "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip"),
        "latest-mac-x64.yml": manifest("CoByte-1.2.3-x64.zip"),
        "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe"),
        "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe"),
        "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage"),
        "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage"),
      };
      yield* Effect.forEach(Object.entries(fixtures), ([fileName, contents]) =>
        fs.writeFileString(path.join(releaseAssetsDir, fileName), contents),
      );

      yield* mergeReleaseUpdateManifestFiles(releaseAssetsDir);

      const mac = yield* fs.readFileString(path.join(releaseAssetsDir, "latest-mac.yml"));
      const win = yield* fs.readFileString(path.join(releaseAssetsDir, "latest.yml"));
      assert.include(mac, "CoByte-1.2.3-arm64.zip");
      assert.include(mac, "CoByte-1.2.3-x64.zip");
      assert.include(win, "CoByte-1.2.3-arm64.exe");
      assert.include(win, "CoByte-1.2.3-x64.exe");
      assert.isFalse(yield* fs.exists(path.join(releaseAssetsDir, "latest-mac-x64.yml")));
      assert.isFalse(yield* fs.exists(path.join(releaseAssetsDir, "latest-win-arm64.yml")));
      assert.isFalse(yield* fs.exists(path.join(releaseAssetsDir, "latest-win-x64.yml")));
      assert.isTrue(yield* fs.exists(path.join(releaseAssetsDir, "latest-linux.yml")));
      assert.isTrue(yield* fs.exists(path.join(releaseAssetsDir, "latest-linux-arm64.yml")));
    }),
  );

  it.effect.each([
    {
      platform: "macOS",
      fixtures: [
        "latest-mac.yml",
        "latest-mac-x64.yml",
        "beta-win-arm64.yml",
        "beta-win-x64.yml",
        "latest-linux.yml",
        "latest-linux-arm64.yml",
        "beta-linux.yml",
        "beta-linux-arm64.yml",
      ],
    },
    {
      platform: "macOS",
      fixtures: [
        "latest-mac.yml",
        "latest-mac-x64.yml",
        "latest-win-arm64.yml",
        "latest-win-x64.yml",
        "latest-linux.yml",
        "latest-linux-arm64.yml",
        "beta-linux.yml",
        "beta-linux-arm64.yml",
      ],
    },
    {
      platform: "macOS",
      fixtures: [
        "latest-mac.yml",
        "latest-win-arm64.yml",
        "latest-win-x64.yml",
        "latest-linux.yml",
        "latest-linux-arm64.yml",
      ],
    },
    {
      platform: "macOS",
      fixtures: [
        "latest-mac-x64.yml",
        "latest-win-arm64.yml",
        "latest-win-x64.yml",
        "latest-linux.yml",
        "latest-linux-arm64.yml",
      ],
    },
    {
      platform: "Windows",
      fixtures: [
        "latest-mac.yml",
        "latest-mac-x64.yml",
        "latest-win-arm64.yml",
        "latest-linux.yml",
        "latest-linux-arm64.yml",
      ],
    },
    {
      platform: "Windows",
      fixtures: [
        "latest-mac.yml",
        "latest-mac-x64.yml",
        "latest-win-x64.yml",
        "latest-linux.yml",
        "latest-linux-arm64.yml",
      ],
    },
    {
      platform: "Linux",
      fixtures: [
        "latest-mac.yml",
        "latest-mac-x64.yml",
        "latest-win-arm64.yml",
        "latest-win-x64.yml",
        "latest-linux.yml",
      ],
    },
    {
      platform: "Linux",
      fixtures: [
        "latest-mac.yml",
        "latest-mac-x64.yml",
        "latest-win-arm64.yml",
        "latest-win-x64.yml",
        "latest-linux-arm64.yml",
      ],
    },
    {
      platform: "Linux",
      fixtures: [
        "latest-mac.yml",
        "latest-mac-x64.yml",
        "latest-win-arm64.yml",
        "latest-win-x64.yml",
      ],
    },
  ] as const)("refuses a one-architecture or missing $platform release", ({ platform, fixtures }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const releaseAssetsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "merge-release-update-manifests-incomplete-",
      });
      yield* Effect.forEach(fixtures, (fileName) =>
        fs.writeFileString(path.join(releaseAssetsDir, fileName), manifest(fileName)),
      );

      const exit = yield* mergeReleaseUpdateManifestFiles(releaseAssetsDir).pipe(Effect.exit);

      assert.equal(exit._tag, "Failure");
      assert.include(String(exit), `Incomplete ${platform} updater manifests`);
      // Verify failure happens BEFORE writing or deleting any manifest on disk.
      for (const fileName of fixtures) {
        assert.equal(
          yield* fs.readFileString(path.join(releaseAssetsDir, fileName)),
          manifest(fileName),
        );
      }
      assert.isFalse(yield* fs.exists(path.join(releaseAssetsDir, "latest.yml")));
    }),
  );

  it.effect("allows standalone macOS arm64 manifests when allowMacArm64Only is enabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const releaseAssetsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "merge-release-update-manifests-arm64-only-",
      });
      const fixtures = {
        "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip"),
        "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe"),
        "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe"),
        "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage"),
        "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage"),
      };
      yield* Effect.forEach(Object.entries(fixtures), ([fileName, contents]) =>
        fs.writeFileString(path.join(releaseAssetsDir, fileName), contents),
      );

      yield* mergeReleaseUpdateManifestFiles(releaseAssetsDir, { allowMacArm64Only: true });

      const mac = yield* fs.readFileString(path.join(releaseAssetsDir, "latest-mac.yml"));
      const win = yield* fs.readFileString(path.join(releaseAssetsDir, "latest.yml"));
      assert.include(mac, "CoByte-1.2.3-arm64.zip");
      assert.notInclude(mac, "x64");
      assert.include(win, "CoByte-1.2.3-arm64.exe");
      assert.include(win, "CoByte-1.2.3-x64.exe");
    }),
  );

  it.effect("normalizes standalone Windows x64 manifests when allowWinX64Only is enabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const releaseAssetsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "merge-release-update-manifests-win-x64-only-",
      });
      const fixtures = {
        "beta-mac.yml": manifest("CoByte-1.2.3-beta.1-arm64.zip"),
        "beta-mac-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.zip"),
        "beta-win-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.exe"),
        "beta-linux.yml": manifest("CoByte-1.2.3-beta.1-x86_64.AppImage"),
        "beta-linux-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.AppImage"),
      };
      yield* Effect.forEach(Object.entries(fixtures), ([fileName, contents]) =>
        fs.writeFileString(path.join(releaseAssetsDir, fileName), contents),
      );

      yield* mergeReleaseUpdateManifestFiles(releaseAssetsDir, { allowWinX64Only: true });

      const mac = yield* fs.readFileString(path.join(releaseAssetsDir, "beta-mac.yml"));
      const win = yield* fs.readFileString(path.join(releaseAssetsDir, "beta.yml"));
      assert.include(mac, "CoByte-1.2.3-beta.1-arm64.zip");
      assert.include(mac, "CoByte-1.2.3-beta.1-x64.zip");
      assert.include(win, "CoByte-1.2.3-beta.1-x64.exe");
      assert.notInclude(win, "arm64");
      assert.isFalse(yield* fs.exists(path.join(releaseAssetsDir, "beta-win-x64.yml")));
    }),
  );

  it.effect("still rejects missing Windows x64 manifest when allowWinX64Only is enabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const releaseAssetsDir = yield* fs.makeTempDirectoryScoped({
        prefix: "merge-release-update-manifests-win-missing-x64-",
      });
      const fixtures = {
        "beta-mac.yml": manifest("CoByte-1.2.3-beta.1-arm64.zip"),
        "beta-mac-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.zip"),
        "beta-win-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.exe"),
        "beta-linux.yml": manifest("CoByte-1.2.3-beta.1-x86_64.AppImage"),
        "beta-linux-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.AppImage"),
      };
      yield* Effect.forEach(Object.entries(fixtures), ([fileName, contents]) =>
        fs.writeFileString(path.join(releaseAssetsDir, fileName), contents),
      );

      const exit = yield* mergeReleaseUpdateManifestFiles(releaseAssetsDir, {
        allowWinX64Only: true,
      }).pipe(Effect.exit);

      assert.equal(exit._tag, "Failure");
      assert.include(String(exit), "Incomplete Windows updater manifests: beta is missing its x64");
    }),
  );

  it.effect(
    "preserves matching databaseMigration across merged and normalized architecture manifests",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fullDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-db-migration-",
        });
        yield* Effect.forEach(
          Object.entries({
            "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip", 124),
            "latest-mac-x64.yml": manifest("CoByte-1.2.3-x64.zip", 124),
            "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe", 124),
            "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe", 124),
            "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage", 124),
            "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage", 124),
          }),
          ([fileName, contents]) => fs.writeFileString(path.join(fullDir, fileName), contents),
        );

        yield* mergeReleaseUpdateManifestFiles(fullDir);

        assert.include(
          yield* fs.readFileString(path.join(fullDir, "latest-mac.yml")),
          "databaseMigration: 124\n",
        );
        assert.include(
          yield* fs.readFileString(path.join(fullDir, "latest.yml")),
          "databaseMigration: 124\n",
        );

        const singleArchDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-db-migration-single-",
        });
        yield* Effect.forEach(
          Object.entries({
            "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip", 124),
            "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe", 124),
            "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage", 124),
            "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage", 124),
          }),
          ([fileName, contents]) =>
            fs.writeFileString(path.join(singleArchDir, fileName), contents),
        );

        yield* mergeReleaseUpdateManifestFiles(singleArchDir, {
          allowMacArm64Only: true,
          allowWinX64Only: true,
        });

        assert.include(
          yield* fs.readFileString(path.join(singleArchDir, "latest-mac.yml")),
          "databaseMigration: 124\n",
        );
        assert.include(
          yield* fs.readFileString(path.join(singleArchDir, "latest.yml")),
          "databaseMigration: 124\n",
        );
      }),
  );

  it.effect(
    "rejects mismatched or partially omitted databaseMigration across paired architecture manifests",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const differentValuesDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-db-mismatch-",
        });
        yield* Effect.forEach(
          Object.entries({
            "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip", 124),
            "latest-mac-x64.yml": manifest("CoByte-1.2.3-x64.zip", 125),
            "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe", 124),
            "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe", 124),
            "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage", 124),
            "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage", 124),
          }),
          ([fileName, contents]) =>
            fs.writeFileString(path.join(differentValuesDir, fileName), contents),
        );
        const mismatchExit = yield* mergeReleaseUpdateManifestFiles(differentValuesDir).pipe(
          Effect.exit,
        );
        assert.equal(mismatchExit._tag, "Failure");
        assert.include(String(mismatchExit), "conflicting 'databaseMigration' values");

        const partialOmissionDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-db-partial-",
        });
        yield* Effect.forEach(
          Object.entries({
            "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip", 124),
            "latest-mac-x64.yml": manifest("CoByte-1.2.3-x64.zip", 124),
            "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe", 124),
            "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe"),
            "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage", 124),
            "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage", 124),
          }),
          ([fileName, contents]) =>
            fs.writeFileString(path.join(partialOmissionDir, fileName), contents),
        );
        const partialExit = yield* mergeReleaseUpdateManifestFiles(partialOmissionDir).pipe(
          Effect.exit,
        );
        assert.equal(partialExit._tag, "Failure");
        assert.include(String(partialExit), "conflicting 'databaseMigration' values");

        // Linux databaseMigration mismatch must fail BEFORE writing or deleting macOS/Windows outputs.
        const linuxMismatchDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-db-linux-mismatch-",
        });
        yield* Effect.forEach(
          Object.entries({
            "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip", 124),
            "latest-mac-x64.yml": manifest("CoByte-1.2.3-x64.zip", 124),
            "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe", 124),
            "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe", 124),
            "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage", 124),
            "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage", 125),
          }),
          ([fileName, contents]) =>
            fs.writeFileString(path.join(linuxMismatchDir, fileName), contents),
        );
        const linuxMismatchExit = yield* mergeReleaseUpdateManifestFiles(linuxMismatchDir, {
          requireDatabaseMigration: true,
        }).pipe(Effect.exit);
        assert.equal(linuxMismatchExit._tag, "Failure");
        assert.include(String(linuxMismatchExit), "conflicting 'databaseMigration' values");
        assert.isTrue(yield* fs.exists(path.join(linuxMismatchDir, "latest-mac-x64.yml")));
        assert.isTrue(yield* fs.exists(path.join(linuxMismatchDir, "latest-win-x64.yml")));
        assert.isFalse(yield* fs.exists(path.join(linuxMismatchDir, "latest.yml")));
      }),
  );

  it.effect(
    "enforces positive databaseMigration across paired, normalized, and Linux manifests when requireDatabaseMigration is enabled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // Both paired architectures omit databaseMigration -> rejected when required.
        const bothMissingDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-db-required-missing-",
        });
        yield* Effect.forEach(
          Object.entries({
            "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip"),
            "latest-mac-x64.yml": manifest("CoByte-1.2.3-x64.zip"),
            "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe"),
            "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe"),
            "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage"),
            "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage"),
          }),
          ([fileName, contents]) =>
            fs.writeFileString(path.join(bothMissingDir, fileName), contents),
        );
        const bothMissingExit = yield* mergeReleaseUpdateManifestFiles(bothMissingDir, {
          requireDatabaseMigration: true,
        }).pipe(Effect.exit);
        assert.equal(bothMissingExit._tag, "Failure");
        assert.include(String(bothMissingExit), "missing or non-positive 'databaseMigration'");

        // Linux manifest missing databaseMigration -> rejected when required, before any files are mutated.
        const linuxMissingDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-db-required-linux-",
        });
        yield* Effect.forEach(
          Object.entries({
            "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip", 124),
            "latest-mac-x64.yml": manifest("CoByte-1.2.3-x64.zip", 124),
            "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe", 124),
            "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe", 124),
            "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage"),
            "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage", 124),
          }),
          ([fileName, contents]) =>
            fs.writeFileString(path.join(linuxMissingDir, fileName), contents),
        );
        const linuxMissingExit = yield* mergeReleaseUpdateManifestFiles(linuxMissingDir, {
          requireDatabaseMigration: true,
        }).pipe(Effect.exit);
        assert.equal(linuxMissingExit._tag, "Failure");
        assert.include(String(linuxMissingExit), "Linux update manifest");
        assert.isTrue(yield* fs.exists(path.join(linuxMissingDir, "latest-mac-x64.yml")));
        assert.isFalse(yield* fs.exists(path.join(linuxMissingDir, "latest.yml")));

        // All paired and Linux manifests carry matching positive databaseMigration -> succeeds.
        const validDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-db-required-ok-",
        });
        yield* Effect.forEach(
          Object.entries({
            "latest-mac.yml": manifest("CoByte-1.2.3-arm64.zip", 124),
            "latest-mac-x64.yml": manifest("CoByte-1.2.3-x64.zip", 124),
            "latest-win-arm64.yml": manifest("CoByte-1.2.3-arm64.exe", 124),
            "latest-win-x64.yml": manifest("CoByte-1.2.3-x64.exe", 124),
            "latest-linux.yml": manifest("CoByte-1.2.3-x86_64.AppImage", 124),
            "latest-linux-arm64.yml": manifest("CoByte-1.2.3-arm64.AppImage", 124),
          }),
          ([fileName, contents]) => fs.writeFileString(path.join(validDir, fileName), contents),
        );
        yield* mergeReleaseUpdateManifestFiles(validDir, { requireDatabaseMigration: true });

        assert.include(
          yield* fs.readFileString(path.join(validDir, "latest-mac.yml")),
          "databaseMigration: 124\n",
        );
        assert.include(
          yield* fs.readFileString(path.join(validDir, "latest.yml")),
          "databaseMigration: 124\n",
        );
      }),
  );

  it.effect(
    "enforces strict Linux x64 and arm64 pairing before writing or deleting any manifest (R9-3)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        for (const scenario of [
          {
            name: "missing Linux x64",
            files: {
              "beta-mac.yml": manifest("CoByte-1.2.3-beta.1-arm64.zip", 124),
              "beta-mac-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.zip", 124),
              "beta-win-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.exe", 124),
              "beta-win-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.exe", 124),
              "beta-linux-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.AppImage", 124),
            },
            expectedError: "Incomplete Linux updater manifests: beta is missing its x64 manifest.",
          },
          {
            name: "missing Linux arm64",
            files: {
              "beta-mac.yml": manifest("CoByte-1.2.3-beta.1-arm64.zip", 124),
              "beta-mac-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.zip", 124),
              "beta-win-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.exe", 124),
              "beta-win-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.exe", 124),
              "beta-linux.yml": manifest("CoByte-1.2.3-beta.1-x86_64.AppImage", 124),
            },
            expectedError:
              "Incomplete Linux updater manifests: beta is missing its arm64 manifest.",
          },
          {
            name: "missing both Linux manifests",
            files: {
              "beta-mac.yml": manifest("CoByte-1.2.3-beta.1-arm64.zip", 124),
              "beta-mac-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.zip", 124),
              "beta-win-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.exe", 124),
              "beta-win-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.exe", 124),
            },
            expectedError: "Incomplete Linux updater manifests: no architecture manifests found.",
          },
        ]) {
          const dir = yield* fs.makeTempDirectoryScoped({
            prefix: "merge-release-update-manifests-r9-3-",
          });
          yield* Effect.forEach(Object.entries(scenario.files), ([fileName, contents]) =>
            fs.writeFileString(path.join(dir, fileName), contents),
          );

          const exit = yield* mergeReleaseUpdateManifestFiles(dir, {
            requireDatabaseMigration: true,
          }).pipe(Effect.exit);
          assert.equal(exit._tag, "Failure", `Expected failure for ${scenario.name}`);
          assert.include(String(exit), scenario.expectedError);
          assert.isTrue(yield* fs.exists(path.join(dir, "beta-mac-x64.yml")));
          assert.isTrue(yield* fs.exists(path.join(dir, "beta-win-arm64.yml")));
          assert.isTrue(yield* fs.exists(path.join(dir, "beta-win-x64.yml")));
          assert.isFalse(yield* fs.exists(path.join(dir, "beta.yml")));
        }

        // Complete 6-target release succeeds.
        const completeDir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-r9-3-complete-",
        });
        yield* Effect.forEach(
          Object.entries({
            "beta-mac.yml": manifest("CoByte-1.2.3-beta.1-arm64.zip", 124),
            "beta-mac-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.zip", 124),
            "beta-win-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.exe", 124),
            "beta-win-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.exe", 124),
            "beta-linux.yml": manifest("CoByte-1.2.3-beta.1-x86_64.AppImage", 124),
            "beta-linux-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.AppImage", 124),
          }),
          ([fileName, contents]) => fs.writeFileString(path.join(completeDir, fileName), contents),
        );
        yield* mergeReleaseUpdateManifestFiles(completeDir, { requireDatabaseMigration: true });
        assert.isTrue(yield* fs.exists(path.join(completeDir, "beta-mac.yml")));
        assert.isTrue(yield* fs.exists(path.join(completeDir, "beta.yml")));
        assert.isTrue(yield* fs.exists(path.join(completeDir, "beta-linux.yml")));
        assert.isTrue(yield* fs.exists(path.join(completeDir, "beta-linux-arm64.yml")));
      }),
  );

  it.effect(
    "fails default strict Beta manifest aggregation when only win32/arm64 is missing and matches release.yml contract (R8-5)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const missingWinArm64Dir = yield* fs.makeTempDirectoryScoped({
          prefix: "merge-release-update-manifests-beta-missing-win-arm64-",
        });
        yield* Effect.forEach(
          Object.entries({
            "beta-mac.yml": manifest("CoByte-1.2.3-beta.1-arm64.zip", 124),
            "beta-mac-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.zip", 124),
            "beta-win-x64.yml": manifest("CoByte-1.2.3-beta.1-x64.exe", 124),
            "beta-linux.yml": manifest("CoByte-1.2.3-beta.1-x86_64.AppImage", 124),
            "beta-linux-arm64.yml": manifest("CoByte-1.2.3-beta.1-arm64.AppImage", 124),
          }),
          ([fileName, contents]) =>
            fs.writeFileString(path.join(missingWinArm64Dir, fileName), contents),
        );

        const missingExit = yield* mergeReleaseUpdateManifestFiles(missingWinArm64Dir, {
          requireDatabaseMigration: true,
        }).pipe(Effect.exit);
        assert.equal(missingExit._tag, "Failure");
        assert.include(
          String(missingExit),
          "Incomplete Windows updater manifests: beta is missing its arm64 manifest.",
        );

        // Adding beta-win-arm64.yml completes the strict merge into beta.yml with both x64 and arm64.
        yield* fs.writeFileString(
          path.join(missingWinArm64Dir, "beta-win-arm64.yml"),
          manifest("CoByte-1.2.3-beta.1-arm64.exe", 124),
        );
        yield* mergeReleaseUpdateManifestFiles(missingWinArm64Dir, {
          requireDatabaseMigration: true,
        });

        const mergedWinBeta = yield* fs.readFileString(path.join(missingWinArm64Dir, "beta.yml"));
        assert.include(mergedWinBeta, "CoByte-1.2.3-beta.1-x64.exe");
        assert.include(mergedWinBeta, "CoByte-1.2.3-beta.1-arm64.exe");
        assert.include(mergedWinBeta, "databaseMigration: 124\n");

        // Verify .github/workflows/release.yml enforces signed win-arm64 build, windows-11-arm
        // Authenticode + publisherName verification, and strict manifest merge without --allow-win-x64-only.
        const releaseWorkflow = yield* fs.readFileString(
          path.resolve(import.meta.dirname, "../.github/workflows/release.yml"),
        );
        assert.notInclude(releaseWorkflow, "--allow-win-x64-only");
        assert.include(
          releaseWorkflow,
          "for target in mac-arm64 mac-x64 linux-x64 linux-arm64 win-x64 win-arm64; do",
        );
        assert.include(releaseWorkflow, "verify_branch_win_arm64:");
        assert.include(releaseWorkflow, "runs-on: windows-11-arm");
        assert.include(releaseWorkflow, "rust: aarch64-pc-windows-msvc");
      }),
  );
});
