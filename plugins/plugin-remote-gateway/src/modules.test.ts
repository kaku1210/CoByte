import { describe, expect, it } from "vite-plus/test";
import { parseUnifiedDiff } from "../../../packages/ui-modules/diff-viewer/index.mjs";
import {
  DEFAULT_COMMANDS,
  filterCommands,
  renderCommandTemplate,
} from "../../../packages/ui-modules/quick-commands/index.mjs";
import { selectImageAttachments } from "../../../packages/ui-modules/media-viewer/index.mjs";
import {
  BoundedLogBuffer,
  normalizeLogLine,
} from "../../../packages/ui-modules/terminal-lite/index.mjs";
import { listRemoteUiModules, resolveRemoteModuleId } from "./modules.ts";

describe("shared first-batch on-demand UI modules", () => {
  it("lists all four modules with valid SHA-256 digests and maps legacy alias", async () => {
    const modules = await listRemoteUiModules();
    expect(modules.map((m) => m.id)).toEqual([
      "ui.diff-viewer",
      "ui.quick-commands",
      "ui.media-viewer",
      "ui.terminal-lite",
    ]);
    for (const mod of modules) {
      expect(mod.sizeBytes).toBeGreaterThan(200);
      expect(mod.sha256).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(resolveRemoteModuleId("builtin.remote-gateway")).toBe("ui.quick-commands");
    expect(resolveRemoteModuleId("ui.unknown")).toBeNull();
  });

  it("loads modules from an explicit packaged COBYTE_UI_MODULES_DIR root", async () => {
    const prev = process.env.COBYTE_UI_MODULES_DIR;
    const NodeFS = await import("node:fs");
    const NodeOS = await import("node:os");
    const NodePath = await import("node:path");
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-ui-mod-pkg-"));
    try {
      for (const dir of ["diff-viewer", "quick-commands", "media-viewer", "terminal-lite"]) {
        NodeFS.mkdirSync(NodePath.join(tmpRoot, dir), { recursive: true });
        NodeFS.copyFileSync(
          NodePath.resolve(import.meta.dirname, "../../../packages/ui-modules", dir, "index.mjs"),
          NodePath.join(tmpRoot, dir, "index.mjs"),
        );
      }
      process.env.COBYTE_UI_MODULES_DIR = tmpRoot;
      const modules = await listRemoteUiModules();
      expect(modules).toHaveLength(4);
    } finally {
      if (prev === undefined) delete process.env.COBYTE_UI_MODULES_DIR;
      else process.env.COBYTE_UI_MODULES_DIR = prev;
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("parses unified diffs with line numbers and per-file stats", () => {
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "src/app.ts", status: "M", additions: 2, deletions: 1 });
    expect(files[0]?.lines.map((l: { kind: string }) => l.kind)).toEqual([
      "hunk",
      "ctx",
      "del",
      "add",
      "add",
    ]);
  });

  it("renders quick command templates and filters by category and search query", () => {
    expect(renderCommandTemplate("Check {{branch}} for {{scope}}", { branch: "develop" })).toBe(
      "Check develop for <scope>",
    );
    const review = filterCommands(DEFAULT_COMMANDS, "review", "Review");
    expect(review.length).toBeGreaterThanOrEqual(1);
    expect(filterCommands(DEFAULT_COMMANDS, "/compact", "Slash")).toHaveLength(1);
  });

  it("selects only image attachments for the encrypted media viewer", () => {
    const selected = selectImageAttachments({
      attachments: [
        { id: "1", name: "shot.png", mimeType: "image/png" },
        { id: "2", name: "notes.txt", mimeType: "text/plain" },
        { id: "3", name: "thumb.webp", mimeType: "image/webp" },
      ],
    });
    expect(selected.map((a: { id: string }) => a.id)).toEqual(["1", "3"]);
  });

  it("enforces bounded ring-buffer eviction and ANSI stripping in read-only terminal viewer", () => {
    const esc = String.fromCharCode(27);
    expect(normalizeLogLine(`${esc}[31mERROR: build failed${esc}[0m`)).toEqual({
      text: "ERROR: build failed",
      level: "error",
    });

    const buffer = new BoundedLogBuffer(20);
    for (let i = 1; i <= 50; i++) {
      buffer.push(`line ${i}${i % 10 === 0 ? " WARNING slow" : ""}`);
    }
    expect(buffer.lines).toHaveLength(20);
    expect(buffer.dropped).toBe(30);
    expect(buffer.lines[0]?.text).toBe("line 31");
    expect(buffer.query("", "warn")).toHaveLength(2);
  });
});
