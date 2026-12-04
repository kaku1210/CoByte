// @effect-diagnostics nodeBuiltinImport:off -- Verifies NTFS hardlink identity and file stats directly in tests.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { describe } from "vite-plus/test";
import { prepareStagedLocalUpdate } from "./localUpdateStaging.ts";

describe("prepareStagedLocalUpdate", () => {
  it.live(
    "hardlinks unchanged files, copies modified files (including same-size diffs), and preserves the uninstaller",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-stage-test-" });
        const installDir = NodePath.join(root, "CoByte");
        const unpackedDir = NodePath.join(root, "release", "local-unpacked");

        yield* fs.makeDirectory(NodePath.join(installDir, "resources"), { recursive: true });
        yield* fs.makeDirectory(NodePath.join(unpackedDir, "resources"), { recursive: true });

        // Unchanged shared DLL/pak content.
        yield* fs.writeFileString(NodePath.join(installDir, "shared.dll"), "identical-binary-v1");
        yield* fs.writeFileString(NodePath.join(unpackedDir, "shared.dll"), "identical-binary-v1");

        // Same-size modified executable (e.g., PE version resource bump).
        yield* fs.writeFileString(NodePath.join(installDir, "CoByte.exe"), "exe-version-0001");
        yield* fs.writeFileString(NodePath.join(unpackedDir, "CoByte.exe"), "exe-version-0002");

        // Different-size modified app.asar.
        yield* fs.writeFileString(NodePath.join(installDir, "resources", "app.asar"), "old");
        yield* fs.writeFileString(
          NodePath.join(unpackedDir, "resources", "app.asar"),
          "new-larger-asar-payload",
        );

        // Existing NSIS uninstaller in the current install directory.
        yield* fs.writeFileString(NodePath.join(installDir, "Uninstall CoByte.exe"), "uninstaller");

        const resultOpt = yield* prepareStagedLocalUpdate({
          unpackedSourceDir: unpackedDir,
          installDirectory: installDir,
          executableName: "CoByte.exe",
          targetVersion: "0.1.0-plus.20261204.2",
        });

        assert.isTrue(Option.isSome(resultOpt));
        const staged = Option.getOrThrow(resultOpt);
        assert.equal(NodePath.dirname(staged.stageDirectory), root);
        assert.equal(staged.hardlinkedFiles, 1);
        assert.equal(staged.copiedFiles, 2);

        const stagedExe = yield* fs.readFileString(
          NodePath.join(staged.stageDirectory, "CoByte.exe"),
        );
        assert.equal(stagedExe, "exe-version-0002");

        const stagedAsar = yield* fs.readFileString(
          NodePath.join(staged.stageDirectory, "resources", "app.asar"),
        );
        assert.equal(stagedAsar, "new-larger-asar-payload");

        const preservedUninstaller = yield* fs.readFileString(
          NodePath.join(staged.stageDirectory, "Uninstall CoByte.exe"),
        );
        assert.equal(preservedUninstaller, "uninstaller");

        const [origStat, stagedStat] = yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.stat(NodePath.join(installDir, "shared.dll")),
            NodeFSP.stat(NodePath.join(staged.stageDirectory, "shared.dll")),
          ]),
        );
        assert.equal(origStat.ino, stagedStat.ino);
        assert.isAtLeast(stagedStat.nlink, 2);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("returns None cleanly when the unpacked source lacks the expected executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "cobyte-stage-missing-" });
      const installDir = NodePath.join(root, "CoByte");
      const unpackedDir = NodePath.join(root, "local-unpacked");
      yield* fs.makeDirectory(installDir, { recursive: true });
      yield* fs.makeDirectory(unpackedDir, { recursive: true });

      const resultOpt = yield* prepareStagedLocalUpdate({
        unpackedSourceDir: unpackedDir,
        installDirectory: installDir,
        executableName: "CoByte.exe",
        targetVersion: "0.1.0-plus.20261204.2",
      });

      assert.isTrue(Option.isNone(resultOpt));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
