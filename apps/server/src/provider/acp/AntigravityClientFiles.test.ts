import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityClientTextFile } from "./AntigravityClientFiles.ts";

describe("AntigravityClientFiles", () => {
  it.effect(
    "allows outside-workspace reads only in unrestricted full-access and enforces containment otherwise",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cobyte-ag-ws-" });
        const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cobyte-ag-out-" });
        const outsideFile = path.join(outside, "notes.txt");
        yield* fileSystem.writeFileString(outsideFile, "outside-content");

        const readWith = (options: {
          readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
          readonly sandboxPolicy?: unknown;
          readonly approvalPolicy?: unknown;
        }) =>
          readAntigravityClientTextFile({
            fileSystem,
            path,
            allowedRoots: [workspace],
            request: { sessionId: "session-1", path: outsideFile },
            ...options,
          });

        // Unrestricted full-access reads outside workspace cleanly.
        const allowed = yield* readWith({ runtimeMode: "full-access" });
        assert.equal(allowed.content, "outside-content");

        // Restrictive sandboxPolicy keeps strict workspace containment even in full-access.
        for (const sandboxPolicy of [{ type: "readOnly" }, { type: "workspaceWrite" }]) {
          const blocked = yield* readWith({
            runtimeMode: "full-access",
            sandboxPolicy,
          }).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(blocked));
        }

        // Non-full-access runtime modes (and omitted mode) keep strict workspace containment.
        for (const runtimeMode of [
          undefined,
          "auto",
          "auto-accept-edits",
          "approval-required",
        ] as const) {
          const blocked = yield* readWith(runtimeMode === undefined ? {} : { runtimeMode }).pipe(
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(blocked));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
