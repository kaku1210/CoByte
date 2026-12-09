// @effect-diagnostics nodeBuiltinImport:off -- Importer tests construct isolated temp trees and WAL SQLite fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, expect, it } from "vite-plus/test";

import { acquireKernelExclusiveFileLock } from "../../packages/shared/src/externalTunnelLauncher.ts";

import {
  discoverLegacySourcesReadOnly,
  hasLegacyImportReceipt,
  inferLegacySourceBrand,
  resolveAcpPlatformArch,
  runLegacyReadOnlyImport,
  scanLegacySourceReadOnly,
} from "./importer.ts";
import { applyPendingStateDbImportIfPresent } from "../../apps/server/src/plugins/PendingLegacyImport.ts";

function hashFile(filePath: string): string {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");
}

function createLegacyFixture(baseDir: string, label: string) {
  const userdata = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(NodePath.join(userdata, "themes"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(userdata, "attachments"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(userdata, "secrets"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(userdata, "clerk"), { recursive: true });

  NodeFS.writeFileSync(
    NodePath.join(userdata, "settings.json"),
    JSON.stringify({ theme: "dark", sourceLabel: label }),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(userdata, "client-settings.json"),
    JSON.stringify({ fontSize: 14, sourceLabel: label }),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(userdata, "keybindings.json"),
    JSON.stringify([{ key: "ctrl+k", command: "commandPalette.toggle" }]),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(userdata, "themes", "zest-dark.json"),
    JSON.stringify({ name: `Zest (${label})` }),
    "utf8",
  );
  NodeFS.writeFileSync(NodePath.join(userdata, "attachments", "note.txt"), `att-${label}`, "utf8");
  NodeFS.writeFileSync(
    NodePath.join(userdata, "secrets", "provider-env-test.bin"),
    "local-provider-secret",
    "utf8",
  );
  // Telemetry & commercial auth artifacts that MUST NEVER be imported.
  NodeFS.writeFileSync(NodePath.join(userdata, "clerk", "session.json"), '{"clerk":true}', "utf8");
  NodeFS.writeFileSync(NodePath.join(userdata, "anonymous-id"), "anon-123", "utf8");
  NodeFS.writeFileSync(NodePath.join(userdata, "usage-host-id"), "host-456", "utf8");

  // Real WAL-mode SQLite DB mirroring T3 Code & T3 Code Plus schema.
  const dbPath = NodePath.join(userdata, "statev2.sqlite");
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE projection_projects (id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_threads (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL);
    INSERT INTO projection_projects (id, title) VALUES ('proj-1', 'AgentLearn-${label}');
    INSERT INTO orchestration_v2_projection_threads (id, project_id, title) VALUES
      ('thr-1', 'proj-1', 'Thread A (${label})'),
      ('thr-2', 'proj-1', 'Thread B (${label})');
  `);
  db.close();

  // Real WAL-mode usage-estimates.sqlite fixture.
  const usageDbPath = NodePath.join(userdata, "usage-estimates.sqlite");
  const usageDb = new NodeSqlite.DatabaseSync(usageDbPath);
  usageDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE usage_records (id TEXT PRIMARY KEY, tokens INTEGER NOT NULL);
    INSERT INTO usage_records (id, tokens) VALUES ('u-1', 4096);
  `);
  usageDb.close();

  // Managed Antigravity ACP runtime fixture matching AntigravityInstallation layout.
  const platformArch = resolveAcpPlatformArch();
  const releaseId = "7b468fb7b83f0dbd5be39afebc5ce71570de4d1020e248cf1d2461d338f5d0f6";
  const acpManagedDir = NodePath.join(baseDir, "tools", "antigravity-acp", platformArch);
  const acpVersionDir = NodePath.join(acpManagedDir, "versions", releaseId);
  NodeFS.mkdirSync(acpVersionDir, { recursive: true });
  const exeName = platformArch.startsWith("win32-") ? "agy.exe" : "antigravity";
  const exeBody = `fake-acp-binary-${label}`;
  NodeFS.writeFileSync(NodePath.join(acpVersionDir, exeName), exeBody, "utf8");
  NodeFS.writeFileSync(
    NodePath.join(acpVersionDir, ".install-complete.json"),
    JSON.stringify({
      releaseId,
      version: "1.5.17",
      executable: { name: exeName, bytes: Buffer.byteLength(exeBody) },
    }),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(acpManagedDir, "active.json"),
    JSON.stringify({ releaseId }),
    "utf8",
  );

  // Isolated provider sign-in files (Antigravity multi-account tokens + Codex shadow auth)
  // plus runtime logs/caches that MUST NOT be copied.
  const agyAccountDir = NodePath.join(
    userdata,
    "providers",
    "antigravity",
    "df105e20b6d29a8356c3ae3bebe3eccc57360110b25bfd8f2fe386aab18a2267",
    "antigravity-acp",
  );
  NodeFS.mkdirSync(NodePath.join(agyAccountDir, "log"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(agyAccountDir, "antigravity-oauth-token"),
    JSON.stringify({ token: { access_token: `agy-tok-${label}` } }),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(agyAccountDir, "settings.json"),
    JSON.stringify({ auth: { type: "oauth-personal" } }),
    "utf8",
  );
  NodeFS.writeFileSync(NodePath.join(agyAccountDir, "log", "acp.log"), "transient-log", "utf8");

  const codexShadowDir = NodePath.join(userdata, "providers", "codex", "codex_work", "shadow");
  NodeFS.mkdirSync(codexShadowDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(codexShadowDir, "auth.json"),
    JSON.stringify({ access_token: `codex-tok-${label}` }),
    "utf8",
  );

  return userdata;
}

describe("Unified ByteDock, T3 Code Plus & T3 Code Read-Only Importer", () => {
  it("auto-discovers ~/.bytedock, ~/.t3-plus, and ~/.t3, verifies shared compatibility, excludes telemetry, and leaves sources strictly read-only", async () => {
    const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-import-home-"));
    try {
      const t3Dir = NodePath.join(fakeHome, ".t3");
      const t3PlusDir = NodePath.join(fakeHome, ".t3-plus");
      const t3Userdata = createLegacyFixture(t3Dir, "t3code");
      const plusUserdata = createLegacyFixture(t3PlusDir, "t3code-plus");

      // 1. Auto-discovery checks ~/.bytedock, ~/.t3-plus, and ~/.t3 via the exact same schema scanner
      const discovered = discoverLegacySourcesReadOnly(fakeHome);
      assert.strictEqual(discovered.length, 3);
      assert.strictEqual(discovered[0]?.brand, "bytedock");
      assert.strictEqual(discovered[0]?.exists, false);

      assert.strictEqual(discovered[1]?.brand, "t3-plus");
      assert.strictEqual(discovered[1]?.exists, true);
      assert.strictEqual(discovered[1]?.schemaCompatible, true);
      assert.strictEqual(discovered[1]?.projectCount, 1);
      assert.strictEqual(discovered[1]?.threadCount, 2);
      assert.include(discovered[1]?.excludedTelemetryItems ?? [], "clerk");
      assert.include(discovered[1]?.excludedTelemetryItems ?? [], "anonymous-id");

      assert.strictEqual(discovered[2]?.brand, "t3");
      assert.strictEqual(discovered[2]?.exists, true);
      assert.strictEqual(discovered[2]?.schemaCompatible, true);
      assert.strictEqual(discovered[2]?.projectCount, 1);
      assert.strictEqual(discovered[2]?.threadCount, 2);

      // Snapshot source hashes BEFORE import to verify zero mutation
      const beforePlusSettingsHash = hashFile(NodePath.join(plusUserdata, "settings.json"));
      const beforeT3SettingsHash = hashFile(NodePath.join(t3Userdata, "settings.json"));

      // 2. Import from T3 Code Plus into isolated CoByte target (online staged DB mode + ACP runtime)
      const targetPlusRoot = NodePath.join(fakeHome, ".cobyte-from-plus");
      const targetPlus = NodePath.join(targetPlusRoot, "userdata");
      NodeFS.mkdirSync(targetPlus, { recursive: true });
      assert.isFalse(hasLegacyImportReceipt(targetPlus));
      // Simulate an orphaned vacuum-tmp from an interrupted live run to confirm startup cleanup.
      NodeFS.writeFileSync(
        NodePath.join(targetPlus, "usage-estimates.sqlite.vacuum-tmp"),
        "stale-tmp",
        "utf8",
      );
      let ioServed = false;
      const pendingIo = NodeFS.promises
        .stat(NodePath.join(plusUserdata, "statev2.sqlite"))
        .then(() => {
          ioServed = true;
        });
      const plusImport = runLegacyReadOnlyImport({
        sourceBaseDir: t3PlusDir,
        sourceBrand: "t3-plus",
        targetStateDir: targetPlus,
        categories: [
          "settings",
          "keybindings",
          "themes",
          "stateDb",
          "attachments",
          "usageDb",
          "secrets",
          "providerAuth",
          "acpRuntime",
        ],
        overwrite: true,
        deferLockedStateDb: true,
      });

      const duplicate = runLegacyReadOnlyImport({
        sourceBaseDir: t3PlusDir,
        targetStateDir: targetPlus,
        categories: ["stateDb"],
      });
      const [plusReport] = await Promise.all([
        plusImport,
        expect(duplicate).rejects.toThrow("already running"),
      ]);
      assert.isTrue(ioServed, "the server must process I/O before the import finishes");
      await pendingIo;
      assert.strictEqual(plusReport.sourceReadOnlyVerified, true);
      assert.strictEqual(plusReport.restartRequired, true);
      assert.isTrue(hasLegacyImportReceipt(targetPlus));
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetPlus, "settings.json")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetPlus, "keybindings.json")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetPlus, "themes", "zest-dark.json")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetPlus, "attachments", "note.txt")));
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(targetPlus, "secrets", "provider-env-test.bin")),
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetPlus, "statev2.sqlite.pending-import")));
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(targetPlus, "usage-estimates.sqlite.pending-import")),
      );

      // Verify Antigravity ACP runtime was copied as real files (never symlinks)
      const platformArch = resolveAcpPlatformArch();
      const copiedAcpDir = NodePath.join(targetPlusRoot, "tools", "antigravity-acp", platformArch);
      const copiedActive = NodePath.join(copiedAcpDir, "active.json");
      const copiedExe = NodePath.join(
        copiedAcpDir,
        "versions",
        "7b468fb7b83f0dbd5be39afebc5ce71570de4d1020e248cf1d2461d338f5d0f6",
        platformArch.startsWith("win32-") ? "agy.exe" : "antigravity",
      );
      assert.isTrue(NodeFS.existsSync(copiedActive));
      assert.isTrue(NodeFS.existsSync(copiedExe));
      assert.isFalse(NodeFS.lstatSync(copiedAcpDir).isSymbolicLink());
      assert.isFalse(NodeFS.lstatSync(copiedExe).isSymbolicLink());

      // Verify isolated provider sign-ins were copied selectively without runtime logs
      const copiedAgyAcpDir = NodePath.join(
        targetPlus,
        "providers",
        "antigravity",
        "df105e20b6d29a8356c3ae3bebe3eccc57360110b25bfd8f2fe386aab18a2267",
        "antigravity-acp",
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(copiedAgyAcpDir, "antigravity-oauth-token")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(copiedAgyAcpDir, "settings.json")));
      assert.isFalse(NodeFS.existsSync(NodePath.join(copiedAgyAcpDir, "log", "acp.log")));
      assert.isTrue(
        NodeFS.existsSync(
          NodePath.join(targetPlus, "providers", "codex", "codex_work", "shadow", "auth.json"),
        ),
      );

      // Telemetry artifacts MUST NOT exist in target
      assert.isFalse(NodeFS.existsSync(NodePath.join(targetPlus, "clerk")));
      assert.isFalse(NodeFS.existsSync(NodePath.join(targetPlus, "anonymous-id")));
      assert.isFalse(NodeFS.existsSync(NodePath.join(targetPlus, "usage-host-id")));

      // Promote pending DBs on startup and verify stateDb, usageDb, and stale tmp cleanup
      assert.isTrue(applyPendingStateDbImportIfPresent(targetPlus));
      assert.isFalse(
        NodeFS.existsSync(NodePath.join(targetPlus, "usage-estimates.sqlite.vacuum-tmp")),
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetPlus, "usage-estimates.sqlite")));
      const promotedUsageDb = new NodeSqlite.DatabaseSync(
        NodePath.join(targetPlus, "usage-estimates.sqlite"),
        { readOnly: true },
      );
      const usageRow = promotedUsageDb
        .prepare("SELECT tokens FROM usage_records WHERE id = 'u-1'")
        .get() as { readonly tokens: number } | undefined;
      promotedUsageDb.close();
      assert.strictEqual(usageRow?.tokens, 4096);
      const promotedScan = scanLegacySourceReadOnly({ baseDir: targetPlus, brand: "custom" });
      assert.strictEqual(promotedScan.projectCount, 1);
      assert.strictEqual(promotedScan.threadCount, 2);

      // 3. Import from standard T3 Code (~/.t3) with the exact same importer (direct offline DB mode)
      const targetT3 = NodePath.join(fakeHome, ".cobyte-from-t3", "userdata");
      const t3Report = await runLegacyReadOnlyImport({
        sourceBaseDir: t3Dir,
        sourceBrand: "t3",
        targetStateDir: targetT3,
        categories: ["settings", "keybindings", "themes", "stateDb"],
        overwrite: true,
        deferLockedStateDb: false,
      });
      assert.strictEqual(t3Report.restartRequired, false);
      const t3TargetScan = scanLegacySourceReadOnly({ baseDir: targetT3, brand: "custom" });
      assert.strictEqual(t3TargetScan.projectCount, 1);
      assert.strictEqual(t3TargetScan.threadCount, 2);

      // 4. Verify source directories were NEVER mutated
      assert.strictEqual(
        hashFile(NodePath.join(plusUserdata, "settings.json")),
        beforePlusSettingsHash,
      );
      assert.strictEqual(
        hashFile(NodePath.join(t3Userdata, "settings.json")),
        beforeT3SettingsHash,
      );
    } finally {
      NodeFS.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("discovers ~/.bytedock first, infers brand by exact path segments, and imports read-only into ~/.cobyte without mutating source", async () => {
    const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-bytedock-home-"));
    try {
      const byteDockDir = NodePath.join(fakeHome, ".bytedock");
      const byteDockUserdata = createLegacyFixture(byteDockDir, "bytedock");

      assert.strictEqual(inferLegacySourceBrand(byteDockDir), "bytedock");
      assert.strictEqual(inferLegacySourceBrand(byteDockUserdata), "bytedock");
      assert.strictEqual(
        inferLegacySourceBrand(NodePath.join(fakeHome, "backup.t3-plus-archive")),
        "custom",
      );
      assert.strictEqual(
        inferLegacySourceBrand(NodePath.join(fakeHome, "my.bytedock.bak")),
        "custom",
      );

      const discovered = discoverLegacySourcesReadOnly(fakeHome);
      assert.strictEqual(discovered.length, 3);
      assert.strictEqual(discovered[0]?.brand, "bytedock");
      assert.strictEqual(discovered[0]?.exists, true);
      assert.strictEqual(discovered[0]?.schemaCompatible, true);
      assert.strictEqual(discovered[0]?.projectCount, 1);
      assert.strictEqual(discovered[0]?.threadCount, 2);
      assert.include(discovered[0]?.excludedTelemetryItems ?? [], "clerk");

      const beforeSettingsHash = hashFile(NodePath.join(byteDockUserdata, "settings.json"));
      const beforeKeybindingsHash = hashFile(NodePath.join(byteDockUserdata, "keybindings.json"));
      const beforeDbHash = hashFile(NodePath.join(byteDockUserdata, "statev2.sqlite"));

      const targetRoot = NodePath.join(fakeHome, ".cobyte");
      const targetUserdata = NodePath.join(targetRoot, "userdata");
      const report = await runLegacyReadOnlyImport({
        sourceBaseDir: byteDockDir,
        targetStateDir: targetUserdata,
        categories: [
          "settings",
          "keybindings",
          "themes",
          "stateDb",
          "attachments",
          "usageDb",
          "secrets",
          "providerAuth",
          "acpRuntime",
        ],
        overwrite: true,
        deferLockedStateDb: false,
      });

      assert.strictEqual(report.sourceBrand, "bytedock");
      assert.strictEqual(report.sourceReadOnlyVerified, true);
      assert.strictEqual(report.restartRequired, false);
      assert.isTrue(hasLegacyImportReceipt(targetUserdata));
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetUserdata, "settings.json")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetUserdata, "keybindings.json")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetUserdata, "statev2.sqlite")));
      assert.isTrue(NodeFS.existsSync(NodePath.join(targetUserdata, "usage-estimates.sqlite")));
      assert.isTrue(
        NodeFS.existsSync(
          NodePath.join(targetUserdata, "providers", "codex", "codex_work", "shadow", "auth.json"),
        ),
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(targetUserdata, "clerk")));
      assert.isFalse(NodeFS.existsSync(NodePath.join(targetUserdata, "anonymous-id")));

      const targetScan = scanLegacySourceReadOnly({ baseDir: targetUserdata, brand: "custom" });
      assert.strictEqual(targetScan.projectCount, 1);
      assert.strictEqual(targetScan.threadCount, 2);

      // Source ~/.bytedock files MUST remain untouched.
      assert.strictEqual(
        hashFile(NodePath.join(byteDockUserdata, "settings.json")),
        beforeSettingsHash,
      );
      assert.strictEqual(
        hashFile(NodePath.join(byteDockUserdata, "keybindings.json")),
        beforeKeybindingsHash,
      );
      assert.strictEqual(hashFile(NodePath.join(byteDockUserdata, "statev2.sqlite")), beforeDbHash);
    } finally {
      NodeFS.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("supplements missing Antigravity account tokens from sibling legacy sources and snapshots WAL conversations + brain cleanly", async () => {
    const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-agy-full-"));
    try {
      const defaultHash = NodeCrypto.createHash("sha256").update("antigravity").digest("hex");
      const secondHash = NodeCrypto.createHash("sha256")
        .update("antigravity_gemini_ultra_endto1217")
        .digest("hex");

      // Primary ~/.bytedock: secondHash has fresh antigravity-oauth-token + WAL conversations + brain;
      // defaultHash exists in settings & disk (installation_id + jetski_state.pbtxt) but LACKS token files.
      const byteDockDir = NodePath.join(fakeHome, ".bytedock");
      const byteDockUserdata = NodePath.join(byteDockDir, "userdata");
      const bdDefaultProfile = NodePath.join(
        byteDockUserdata,
        "providers",
        "antigravity",
        defaultHash,
      );
      const bdDefaultAcp = NodePath.join(bdDefaultProfile, "antigravity-acp");
      const bdSecondProfile = NodePath.join(
        byteDockUserdata,
        "providers",
        "antigravity",
        secondHash,
      );
      const bdSecondAcp = NodePath.join(bdSecondProfile, "antigravity-acp");
      NodeFS.mkdirSync(NodePath.join(bdDefaultAcp), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(bdSecondAcp, "conversations"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(bdSecondAcp, "brain", "conv-1"), { recursive: true });

      NodeFS.writeFileSync(
        NodePath.join(byteDockUserdata, "settings.json"),
        JSON.stringify({
          providerInstances: {
            antigravity: { driver: "antigravity", enabled: true },
            antigravity_gemini_ultra_endto1217: { driver: "antigravity", enabled: true },
          },
        }),
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(bdDefaultAcp, "installation_id"),
        "bd-install-default",
        "utf8",
      );
      NodeFS.writeFileSync(NodePath.join(bdDefaultAcp, "jetski_state.pbtxt"), "state: bd", "utf8");

      NodeFS.writeFileSync(
        NodePath.join(bdSecondAcp, "antigravity-oauth-token"),
        JSON.stringify({ token: { access_token: "fresh-bytedock-token", refresh_token: "rt-bd" } }),
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(bdSecondAcp, "settings.json"),
        '{"auth":{"type":"oauth-personal"}}',
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(bdSecondAcp, "installation_id"),
        "bd-install-second",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(bdSecondAcp, "jetski_state.pbtxt"),
        "state: second",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(bdSecondProfile, "t3-runtime-modes.json"),
        '{"authMethod":"oauth-personal","modes":["auto"]}',
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(bdSecondAcp, "jetbox_summaries_proto.pb"),
        "proto-bytes",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(bdSecondAcp, "brain", "conv-1", "notes.md"),
        "# Antigravity Brain Artifact",
        "utf8",
      );

      // Active WAL-mode conversation DB & summary DB with open WAL writes.
      const convDbPath = NodePath.join(bdSecondAcp, "conversations", "conv-1.db");
      const convDb = new NodeSqlite.DatabaseSync(convDbPath);
      convDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE events (id TEXT PRIMARY KEY, body TEXT NOT NULL);
        INSERT INTO events (id, body) VALUES ('e1', 'hello-from-wal');
      `);
      const sumDbPath = NodePath.join(bdSecondAcp, "conversation_summaries.db");
      const sumDb = new NodeSqlite.DatabaseSync(sumDbPath);
      sumDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE summaries (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        INSERT INTO summaries (id, title) VALUES ('conv-1', 'Summary Title');
      `);

      // Sibling ~/.t3-plus: has BOTH accounts' tokens (older for secondHash, valid for defaultHash).
      const t3PlusDir = NodePath.join(fakeHome, ".t3-plus");
      const t3PlusUserdata = NodePath.join(t3PlusDir, "userdata");
      const plusDefaultAcp = NodePath.join(
        t3PlusUserdata,
        "providers",
        "antigravity",
        defaultHash,
        "antigravity-acp",
      );
      const plusSecondAcp = NodePath.join(
        t3PlusUserdata,
        "providers",
        "antigravity",
        secondHash,
        "antigravity-acp",
      );
      NodeFS.mkdirSync(plusDefaultAcp, { recursive: true });
      NodeFS.mkdirSync(plusSecondAcp, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(plusDefaultAcp, "antigravity-oauth-token"),
        JSON.stringify({
          token: { access_token: "t3plus-default-token", refresh_token: "rt-def" },
        }),
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(plusDefaultAcp, "acp_token.json"),
        JSON.stringify({ client_id: "cid", client_secret: "csec", refresh_token: "rt-def" }),
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(plusDefaultAcp, "settings.json"),
        '{"auth":{"type":"oauth-personal"}}',
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(plusSecondAcp, "antigravity-oauth-token"),
        JSON.stringify({ token: { access_token: "stale-t3plus-token" } }),
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(plusSecondAcp, "acp_token.json"),
        JSON.stringify({ client_id: "stale", client_secret: "stale", refresh_token: "stale" }),
        "utf8",
      );

      try {
        // Scan ~/.bytedock: must discover 2 Antigravity accounts (1 supplemented from T3 Code Plus) + antigravitySessions.
        const scan = scanLegacySourceReadOnly({ baseDir: byteDockDir, brand: "bytedock" });
        const authCat = scan.categories.find((c) => c.category === "providerAuth");
        const sessionsCat = scan.categories.find((c) => c.category === "antigravitySessions");
        assert.isTrue(authCat?.available);
        assert.include(authCat?.detail ?? "", "2 Antigravity accounts");
        assert.include(authCat?.detail ?? "", "1 supplemented from T3 Code Plus");
        assert.isTrue(sessionsCat?.available);
        assert.include(sessionsCat?.detail ?? "", "1 Antigravity profile");

        const targetUserdata = NodePath.join(fakeHome, ".cobyte", "userdata");
        const report = await runLegacyReadOnlyImport({
          sourceBaseDir: byteDockDir,
          sourceBrand: "bytedock",
          targetStateDir: targetUserdata,
          categories: ["settings", "providerAuth", "antigravitySessions"],
          overwrite: true,
          deferLockedStateDb: true,
        });
        assert.strictEqual(report.restartRequired, true);

        // Verify defaultHash received supplemented token from ~/.t3-plus while retaining ~/.bytedock metadata.
        const targetDefaultAcp = NodePath.join(
          targetUserdata,
          "providers",
          "antigravity",
          defaultHash,
          "antigravity-acp",
        );
        assert.include(
          NodeFS.readFileSync(NodePath.join(targetDefaultAcp, "antigravity-oauth-token"), "utf8"),
          "t3plus-default-token",
        );
        assert.isTrue(NodeFS.existsSync(NodePath.join(targetDefaultAcp, "acp_token.json")));
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(targetDefaultAcp, "installation_id"), "utf8"),
          "bd-install-default",
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(targetDefaultAcp, "jetski_state.pbtxt"), "utf8"),
          "state: bd",
        );

        // Verify secondHash kept fresh ~/.bytedock token AND did NOT pull stale ~/.t3-plus acp_token.json.
        const targetSecondProfile = NodePath.join(
          targetUserdata,
          "providers",
          "antigravity",
          secondHash,
        );
        const targetSecondAcp = NodePath.join(targetSecondProfile, "antigravity-acp");
        assert.include(
          NodeFS.readFileSync(NodePath.join(targetSecondAcp, "antigravity-oauth-token"), "utf8"),
          "fresh-bytedock-token",
        );
        assert.isFalse(NodeFS.existsSync(NodePath.join(targetSecondAcp, "acp_token.json")));
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(targetSecondAcp, "installation_id"), "utf8"),
          "bd-install-second",
        );
        assert.isTrue(
          NodeFS.existsSync(NodePath.join(targetSecondProfile, "t3-runtime-modes.json")),
        );

        // Verify WAL conversations + summary DB + brain + proto were cleanly snapshotted without WAL sidecars.
        const copiedConvDbPath = NodePath.join(targetSecondAcp, "conversations", "conv-1.db");
        assert.isTrue(NodeFS.existsSync(copiedConvDbPath));
        assert.isFalse(NodeFS.existsSync(`${copiedConvDbPath}-wal`));
        assert.isFalse(NodeFS.existsSync(`${copiedConvDbPath}-shm`));
        const verifyConvDb = new NodeSqlite.DatabaseSync(copiedConvDbPath, { readOnly: true });
        const convRow = verifyConvDb.prepare("SELECT body FROM events WHERE id = 'e1'").get() as
          | { readonly body: string }
          | undefined;
        verifyConvDb.close();
        assert.strictEqual(convRow?.body, "hello-from-wal");

        const verifySumDb = new NodeSqlite.DatabaseSync(
          NodePath.join(targetSecondAcp, "conversation_summaries.db"),
          { readOnly: true },
        );
        const sumRow = verifySumDb
          .prepare("SELECT title FROM summaries WHERE id = 'conv-1'")
          .get() as { readonly title: string } | undefined;
        verifySumDb.close();
        assert.strictEqual(sumRow?.title, "Summary Title");

        assert.strictEqual(
          NodeFS.readFileSync(
            NodePath.join(targetSecondAcp, "brain", "conv-1", "notes.md"),
            "utf8",
          ),
          "# Antigravity Brain Artifact",
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(targetSecondAcp, "jetbox_summaries_proto.pb"), "utf8"),
          "proto-bytes",
        );
      } finally {
        convDb.close();
        sumDb.close();
      }
    } finally {
      NodeFS.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("read-only migrates legacy tunnel/{bin,config}, writes hardened cobyte-tunnel launcher, and rewrites settings.json with 0 source mutations", async () => {
    const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-import-tunnel-"));
    try {
      const legacyRoot = NodePath.join(fakeHome, ".t3");
      const legacyUserdata = NodePath.join(legacyRoot, "userdata");
      const legacyTunnelDir = NodePath.join(legacyRoot, "tunnel");
      const legacyBinDir = NodePath.join(legacyTunnelDir, "bin");
      const legacyCfgDir = NodePath.join(legacyTunnelDir, "config");
      NodeFS.mkdirSync(legacyUserdata, { recursive: true });
      NodeFS.mkdirSync(legacyBinDir, { recursive: true });
      NodeFS.mkdirSync(legacyCfgDir, { recursive: true });

      const hy2BinSrc = NodePath.join(legacyBinDir, "hysteria.exe");
      const hy2CfgSrc = NodePath.join(legacyCfgDir, "hysteria.yaml");
      const frpCfgSrc = NodePath.join(legacyCfgDir, "frpc.toml");
      const legacyLauncherSrc = NodePath.join(legacyTunnelDir, "t3-tunnel.ps1");
      const legacySettingsSrc = NodePath.join(legacyUserdata, "settings.json");

      NodeFS.writeFileSync(hy2BinSrc, "fake-hysteria-binary-bytes", "utf8");
      NodeFS.writeFileSync(
        hy2CfgSrc,
        "server: vps.example.com:443\nauth: secret-pw\ntls:\n  sni: example.com\n",
        "utf8",
      );
      NodeFS.writeFileSync(frpCfgSrc, 'auth.token = "secret-frp"\n', "utf8");
      NodeFS.writeFileSync(
        legacyLauncherSrc,
        `param(\n  [string]$Mode = "ssh",\n  [int]$RemotePort = 3781,\n  [int]$LocalPort = 3774,\n  [string]$SshTarget = 'sv-us-01'\n)\n`,
        "utf8",
      );
      NodeFS.writeFileSync(
        legacySettingsSrc,
        JSON.stringify(
          {
            externalTunnel: {
              enabled: true,
              entryPath: legacyLauncherSrc,
              logPath: NodePath.join(legacyTunnelDir, "logs", "t3-tunnel.log"),
              healthUrl: "https://pc.example.com/.well-known/t3/environment",
              args: "",
              monitorIntervalSec: 30,
              alertOnFailure: true,
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const snapshotHashes = () => ({
        bin: hashFile(hy2BinSrc),
        hy2: hashFile(hy2CfgSrc),
        frp: hashFile(frpCfgSrc),
        launcher: hashFile(legacyLauncherSrc),
        settings: hashFile(legacySettingsSrc),
        tunnelFiles: NodeFS.readdirSync(legacyTunnelDir).sort(),
      });
      const before = snapshotHashes();

      const targetRoot = NodePath.join(fakeHome, ".cobyte");
      const targetUserdata = NodePath.join(targetRoot, "userdata");
      const report = await runLegacyReadOnlyImport({
        sourceBaseDir: legacyRoot,
        sourceBrand: "t3",
        targetStateDir: targetUserdata,
        categories: ["settings"],
        overwrite: true,
      });
      assert.strictEqual(report.sourceReadOnlyVerified, true);

      // Source directory must have ZERO mutations.
      expect(snapshotHashes()).toEqual(before);

      // Target tunnel/{bin,config}, hardened launcher, tunnel-meta.json, and rewritten settings.json must exist.
      const targetTunnelDir = NodePath.join(targetRoot, "tunnel");
      expect(
        NodeFS.readFileSync(NodePath.join(targetTunnelDir, "bin", "hysteria.exe"), "utf8"),
      ).toBe("fake-hysteria-binary-bytes");
      expect(
        NodeFS.readFileSync(NodePath.join(targetTunnelDir, "config", "hysteria.yaml"), "utf8"),
      ).toContain("auth: secret-pw");
      expect(
        NodeFS.readFileSync(NodePath.join(targetTunnelDir, "config", "frpc.toml"), "utf8"),
      ).toContain('auth.token = "secret-frp"');

      const isWin = resolveAcpPlatformArch().startsWith("win32-");
      const expectedEntry = isWin
        ? NodePath.join(targetTunnelDir, "cobyte-tunnel.ps1")
        : NodePath.join(targetTunnelDir, "cobyte-tunnel.sh");
      expect(NodeFS.existsSync(expectedEntry)).toBe(true);
      const launcherContent = NodeFS.readFileSync(expectedEntry, "utf8");
      expect(launcherContent).toContain("3781");
      expect(launcherContent).toContain("3774");
      expect(launcherContent).toContain("sv-us-01");
      if (isWin) {
        expect(NodeFS.existsSync(NodePath.join(targetTunnelDir, "cobyte-tunnel.cmd"))).toBe(true);
        expect(launcherContent).toContain("PROC_THREAD_ATTRIBUTE_JOB_LIST");
      }

      const meta = JSON.parse(
        NodeFS.readFileSync(NodePath.join(targetTunnelDir, "tunnel-meta.json"), "utf8"),
      ) as {
        readonly healthUrl: string;
        readonly mode: string;
        readonly remotePort: number;
        readonly localPort: number;
        readonly sshTarget: string;
      };
      expect(meta).toEqual({
        healthUrl: "https://pc.example.com/.well-known/cobyte/environment",
        allowLegacyEnvironmentFallback: true,
        mode: "ssh",
        remotePort: 3781,
        localPort: 3774,
        sshTarget: "sv-us-01",
      });

      const importedSettings = JSON.parse(
        NodeFS.readFileSync(NodePath.join(targetUserdata, "settings.json"), "utf8"),
      ) as {
        readonly externalTunnel: {
          readonly entryPath: string;
          readonly logPath: string;
          readonly healthUrl: string;
        };
      };
      expect(importedSettings.externalTunnel.entryPath).toBe(expectedEntry);
      expect(importedSettings.externalTunnel.logPath).toBe(
        NodePath.join(targetTunnelDir, "logs", "cobyte-tunnel.log"),
      );
      expect(importedSettings.externalTunnel.healthUrl).toBe(
        "https://pc.example.com/.well-known/cobyte/environment",
      );
    } finally {
      NodeFS.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("Finding 9 & 10: aborts with 0 legacy writes on target junction/symlink escape, and preserves 100% of existing target files & settings.json when overwrite is false", async () => {
    const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-import-f910-"));
    try {
      const legacyRoot = NodePath.join(fakeHome, ".t3");
      const legacyUserdata = NodePath.join(legacyRoot, "userdata");
      const legacyTunnelDir = NodePath.join(legacyRoot, "tunnel");
      NodeFS.mkdirSync(legacyUserdata, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(legacyTunnelDir, "config"), { recursive: true });
      const legacyHy2Path = NodePath.join(legacyTunnelDir, "config", "hysteria.yaml");
      const legacyHy2Original = "server: legacy-vps:443\nauth: legacy-pw\n";
      NodeFS.writeFileSync(legacyHy2Path, legacyHy2Original, "utf8");
      NodeFS.writeFileSync(
        NodePath.join(legacyUserdata, "settings.json"),
        JSON.stringify({
          externalTunnel: {
            enabled: true,
            entryPath: NodePath.join(legacyTunnelDir, "t3-tunnel.ps1"),
            healthUrl: "https://legacy.example.com/.well-known/t3/environment",
          },
        }),
        "utf8",
      );

      // Directory junction at <targetRoot>/tunnel/config pointing into <legacyRoot>/tunnel/config must abort with 0 writes.
      const escapeTargetRoot = NodePath.join(fakeHome, ".cobyte-escape");
      const escapeTargetUserdata = NodePath.join(escapeTargetRoot, "userdata");
      const escapeTargetTunnel = NodePath.join(escapeTargetRoot, "tunnel");
      NodeFS.mkdirSync(escapeTargetUserdata, { recursive: true });
      NodeFS.mkdirSync(escapeTargetTunnel, { recursive: true });
      const junctionPath = NodePath.join(escapeTargetTunnel, "config");
      NodeFS.symlinkSync(
        NodePath.join(legacyTunnelDir, "config"),
        junctionPath,
        resolveAcpPlatformArch().startsWith("win32-") ? "junction" : "dir",
      );
      try {
        await expect(
          runLegacyReadOnlyImport({
            sourceBaseDir: legacyRoot,
            sourceBrand: "t3",
            targetStateDir: escapeTargetUserdata,
            categories: ["settings"],
            overwrite: true,
          }),
        ).rejects.toThrow(/symbolic link|directory junction|legacy/i);
        // Zero writes to legacy AND zero writes to target settings.json!
        expect(NodeFS.readFileSync(legacyHy2Path, "utf8")).toBe(legacyHy2Original);
        expect(NodeFS.existsSync(NodePath.join(escapeTargetUserdata, "settings.json"))).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(escapeTargetTunnel, "tunnel-meta.json"))).toBe(
          false,
        );
      } finally {
        NodeFS.unlinkSync(junctionPath);
      }

      // Atomic overwrite: false against pre-existing target tunnel config & settings.json preserves 100% of existing files.
      const preserveRoot = NodePath.join(fakeHome, ".cobyte-preserve");
      const preserveUserdata = NodePath.join(preserveRoot, "userdata");
      const preserveTunnel = NodePath.join(preserveRoot, "tunnel");
      NodeFS.mkdirSync(preserveUserdata, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(preserveTunnel, "config"), { recursive: true });

      const customSettingsRaw = JSON.stringify(
        {
          theme: "custom-user",
          externalTunnel: {
            enabled: true,
            entryPath: NodePath.join(preserveTunnel, "custom-launcher.ps1"),
            healthUrl: "https://custom.example.com/.well-known/cobyte/environment",
          },
        },
        null,
        2,
      );
      const customHy2Raw = "server: custom-vps:443\nauth: custom-pw\n";
      const customMetaRaw =
        '{"healthUrl":"https://custom.example.com/.well-known/cobyte/environment","remotePort":9999}';
      NodeFS.writeFileSync(
        NodePath.join(preserveUserdata, "settings.json"),
        customSettingsRaw,
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(preserveTunnel, "config", "hysteria.yaml"),
        customHy2Raw,
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(preserveTunnel, "tunnel-meta.json"),
        customMetaRaw,
        "utf8",
      );

      const report = await runLegacyReadOnlyImport({
        sourceBaseDir: legacyRoot,
        sourceBrand: "t3",
        targetStateDir: preserveUserdata,
        categories: ["settings"],
        overwrite: false,
      });
      expect(report.outcomes[0]?.status).toBe("skipped-exists");
      expect(report.outcomes[0]?.filesCopied).toBe(0);
      // 100% of existing target files and settings.json bytes MUST remain untouched.
      expect(NodeFS.readFileSync(NodePath.join(preserveUserdata, "settings.json"), "utf8")).toBe(
        customSettingsRaw,
      );
      expect(
        NodeFS.readFileSync(NodePath.join(preserveTunnel, "config", "hysteria.yaml"), "utf8"),
      ).toBe(customHy2Raw);
      expect(NodeFS.readFileSync(NodePath.join(preserveTunnel, "tunnel-meta.json"), "utf8")).toBe(
        customMetaRaw,
      );
      expect(NodeFS.existsSync(NodePath.join(preserveTunnel, "cobyte-tunnel.ps1"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(preserveTunnel, "cobyte-tunnel.sh"))).toBe(false);

      // Round-2 Finding 7 & 9:
      // (a) settings.json only pre-exists (overwrite:false) -> skips tunnel migration & leaves settings untouched.
      const settingsOnlyRoot = NodePath.join(fakeHome, ".cobyte-settings-only");
      const settingsOnlyUserdata = NodePath.join(settingsOnlyRoot, "userdata");
      const settingsOnlyTunnel = NodePath.join(settingsOnlyRoot, "tunnel");
      NodeFS.mkdirSync(settingsOnlyUserdata, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(settingsOnlyUserdata, "settings.json"),
        customSettingsRaw,
        "utf8",
      );
      const settingsOnlyReport = await runLegacyReadOnlyImport({
        sourceBaseDir: legacyRoot,
        sourceBrand: "t3",
        targetStateDir: settingsOnlyUserdata,
        categories: ["settings"],
        overwrite: false,
      });
      expect(settingsOnlyReport.outcomes[0]?.status).toBe("skipped-exists");
      expect(
        NodeFS.readFileSync(NodePath.join(settingsOnlyUserdata, "settings.json"), "utf8"),
      ).toBe(customSettingsRaw);
      expect(NodeFS.existsSync(settingsOnlyTunnel)).toBe(false);

      // (b) tunnel/ only pre-exists, settings.json absent (overwrite:false) -> leaves tunnel untouched AND
      // newly copied settings.json has zero legacy .t3 externalTunnel paths!
      const tunnelOnlyRoot = NodePath.join(fakeHome, ".cobyte-tunnel-only");
      const tunnelOnlyUserdata = NodePath.join(tunnelOnlyRoot, "userdata");
      const tunnelOnlyTunnel = NodePath.join(tunnelOnlyRoot, "tunnel");
      NodeFS.mkdirSync(tunnelOnlyUserdata, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(tunnelOnlyTunnel, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(tunnelOnlyTunnel, "config", "hysteria.yaml"),
        customHy2Raw,
        "utf8",
      );
      await runLegacyReadOnlyImport({
        sourceBaseDir: legacyRoot,
        sourceBrand: "t3",
        targetStateDir: tunnelOnlyUserdata,
        categories: ["settings"],
        overwrite: false,
      });
      expect(
        NodeFS.readFileSync(NodePath.join(tunnelOnlyTunnel, "config", "hysteria.yaml"), "utf8"),
      ).toBe(customHy2Raw);
      const copiedSettings = JSON.parse(
        NodeFS.readFileSync(NodePath.join(tunnelOnlyUserdata, "settings.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(JSON.stringify(copiedSettings)).not.toContain(".t3");
      expect(copiedSettings.externalTunnel).toBeUndefined();

      // (c) Ancestor NTFS junction BEFORE mkdirSync -> rejected with 0 directories created inside legacy!
      const ancestorJunction = NodePath.join(fakeHome, "ancestor-junction");
      NodeFS.symlinkSync(
        legacyRoot,
        ancestorJunction,
        resolveAcpPlatformArch().startsWith("win32-") ? "junction" : "dir",
      );
      try {
        const nestedTargetState = NodePath.join(ancestorJunction, "brand-new-sub", "userdata");
        await expect(
          runLegacyReadOnlyImport({
            sourceBaseDir: legacyRoot,
            sourceBrand: "t3",
            targetStateDir: nestedTargetState,
            categories: ["settings"],
            overwrite: true,
          }),
        ).rejects.toThrow(/symbolic link|directory junction|legacy/i);
        expect(NodeFS.existsSync(NodePath.join(legacyRoot, "brand-new-sub"))).toBe(false);
      } finally {
        NodeFS.unlinkSync(ancestorJunction);
      }

      // (d) Finding 7: fresh import upgrading /.well-known/t3/environment?token=abc persists
      // allowLegacyEnvironmentFallback: true in tunnel-meta.json with query preserved!
      const legacyQueryRoot = NodePath.join(fakeHome, ".t3-query");
      const legacyQueryUserdata = NodePath.join(legacyQueryRoot, "userdata");
      const legacyQueryTunnel = NodePath.join(legacyQueryRoot, "tunnel");
      NodeFS.mkdirSync(legacyQueryUserdata, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(legacyQueryTunnel, "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(legacyQueryTunnel, "config", "hysteria.yaml"),
        "server: vps:443\nauth: pw\n",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(legacyQueryUserdata, "settings.json"),
        JSON.stringify({
          externalTunnel: {
            enabled: true,
            entryPath: NodePath.join(legacyQueryTunnel, "t3-tunnel.ps1"),
            healthUrl: "https://pc.example.com/.well-known/t3/environment?token=abc",
          },
        }),
        "utf8",
      );
      const freshQueryRoot = NodePath.join(fakeHome, ".cobyte-query-fresh");
      const freshQueryUserdata = NodePath.join(freshQueryRoot, "userdata");
      await runLegacyReadOnlyImport({
        sourceBaseDir: legacyQueryRoot,
        sourceBrand: "t3",
        targetStateDir: freshQueryUserdata,
        categories: ["settings"],
        overwrite: false,
      });
      const migratedMeta = JSON.parse(
        NodeFS.readFileSync(NodePath.join(freshQueryRoot, "tunnel", "tunnel-meta.json"), "utf8"),
      ) as { healthUrl: string; allowLegacyEnvironmentFallback: boolean };
      expect(migratedMeta.healthUrl).toBe(
        "https://pc.example.com/.well-known/cobyte/environment?token=abc",
      );
      expect(migratedMeta.allowLegacyEnvironmentFallback).toBe(true);
    } finally {
      NodeFS.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("Round-3 Findings 8 & 9: persists allowLegacyHealthFallback on healthUrl-only import, prechecks lower target junctions BEFORE mkdirSync, and publishes settings.json atomically with wx", async () => {
    const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-import-r3-"));
    try {
      // Finding 8: healthUrl-only legacy workspace (no tunnel/ dir, blank entryPath) persists
      // allowLegacyHealthFallback: true in settings.json while upgrading /.well-known/t3/environment?x=1.
      const legacyHealthOnlyRoot = NodePath.join(fakeHome, ".t3-health-only");
      const legacyHealthOnlyUserdata = NodePath.join(legacyHealthOnlyRoot, "userdata");
      NodeFS.mkdirSync(legacyHealthOnlyUserdata, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(legacyHealthOnlyUserdata, "settings.json"),
        JSON.stringify({
          externalTunnel: {
            enabled: true,
            entryPath: "",
            healthUrl: "https://host.example.com/.well-known/t3/environment?x=1",
          },
        }),
        "utf8",
      );
      const targetHealthOnlyRoot = NodePath.join(fakeHome, ".cobyte-health-only");
      const targetHealthOnlyUserdata = NodePath.join(targetHealthOnlyRoot, "userdata");
      await runLegacyReadOnlyImport({
        sourceBaseDir: legacyHealthOnlyRoot,
        sourceBrand: "t3",
        targetStateDir: targetHealthOnlyUserdata,
        categories: ["settings"],
        overwrite: false,
      });
      const migratedHealthOnly = JSON.parse(
        NodeFS.readFileSync(NodePath.join(targetHealthOnlyUserdata, "settings.json"), "utf8"),
      ) as {
        externalTunnel: {
          entryPath: string;
          healthUrl: string;
          allowLegacyHealthFallback?: boolean;
        };
      };
      expect(migratedHealthOnly.externalTunnel.entryPath).toBe("");
      expect(migratedHealthOnly.externalTunnel.healthUrl).toBe(
        "https://host.example.com/.well-known/cobyte/environment?x=1",
      );
      expect(migratedHealthOnly.externalTunnel.allowLegacyHealthFallback).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(targetHealthOnlyRoot, "tunnel"))).toBe(false);

      // Prepare full legacy tunnel workspace for Finding 9 tests.
      const legacyRoot = NodePath.join(fakeHome, ".t3");
      const legacyUserdata = NodePath.join(legacyRoot, "userdata");
      const legacyTunnel = NodePath.join(legacyRoot, "tunnel");
      NodeFS.mkdirSync(legacyUserdata, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(legacyTunnel, "config"), { recursive: true });
      const legacyHy2Path = NodePath.join(legacyTunnel, "config", "hysteria.yaml");
      const legacyHy2Original = "server: legacy:443\nauth: secret\n";
      NodeFS.writeFileSync(legacyHy2Path, legacyHy2Original, "utf8");
      NodeFS.writeFileSync(
        NodePath.join(legacyUserdata, "settings.json"),
        JSON.stringify({
          externalTunnel: {
            enabled: true,
            entryPath: NodePath.join(legacyTunnel, "t3-tunnel.ps1"),
            healthUrl: "https://legacy.example.com/.well-known/t3/environment?k=v",
          },
        }),
        "utf8",
      );

      // Finding 9a: lower derived tunnel/config junction when targetStateDir does NOT exist yet ->
      // rejected BEFORE first mkdirSync so 0 target dirs (targetStateDir) are created!
      const precheckRoot = NodePath.join(fakeHome, ".cobyte-r3-precheck");
      const precheckUserdata = NodePath.join(precheckRoot, "userdata");
      const precheckTunnel = NodePath.join(precheckRoot, "tunnel");
      NodeFS.mkdirSync(precheckTunnel, { recursive: true });
      const lowerJunction = NodePath.join(precheckTunnel, "config");
      NodeFS.symlinkSync(
        NodePath.join(legacyTunnel, "config"),
        lowerJunction,
        resolveAcpPlatformArch().startsWith("win32-") ? "junction" : "dir",
      );
      try {
        expect(NodeFS.existsSync(precheckUserdata)).toBe(false);
        await expect(
          runLegacyReadOnlyImport({
            sourceBaseDir: legacyRoot,
            sourceBrand: "t3",
            targetStateDir: precheckUserdata,
            categories: ["settings"],
            overwrite: true,
          }),
        ).rejects.toThrow(/symbolic link|directory junction|legacy/i);
        expect(NodeFS.existsSync(precheckUserdata)).toBe(false);
        expect(NodeFS.readFileSync(legacyHy2Path, "utf8")).toBe(legacyHy2Original);
      } finally {
        NodeFS.unlinkSync(lowerJunction);
      }

      // Finding 9b: settings.json created concurrently right before non-overwrite wx publish ->
      // existing settings.json 100% preserved and 0 staged tunnel files committed!
      const raceRoot = NodePath.join(fakeHome, ".cobyte-r3-race");
      const raceUserdata = NodePath.join(raceRoot, "userdata");
      const raceTunnel = NodePath.join(raceRoot, "tunnel");
      const concurrentSettingsBytes = JSON.stringify({
        theme: "concurrent-winner",
        externalTunnel: { enabled: false, entryPath: "", healthUrl: "" },
      });
      const raceReport = await runLegacyReadOnlyImport({
        sourceBaseDir: legacyRoot,
        sourceBrand: "t3",
        targetStateDir: raceUserdata,
        categories: ["settings"],
        overwrite: false,
        beforeSettingsPublish: (settingsPath) => {
          NodeFS.writeFileSync(settingsPath, concurrentSettingsBytes, "utf8");
        },
      });
      expect(raceReport.outcomes[0]?.status).toBe("skipped-exists");
      expect(raceReport.outcomes[0]?.filesCopied).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(raceUserdata, "settings.json"), "utf8")).toBe(
        concurrentSettingsBytes,
      );
      expect(NodeFS.existsSync(raceTunnel)).toBe(false);
      expect(NodeFS.readFileSync(legacyHy2Path, "utf8")).toBe(legacyHy2Original);
    } finally {
      NodeFS.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("Round-4 Findings 5 & 6: prechecks all 8 derived log paths (target + source symlinks) before first mkdirSync, stages atomically, rolls back on publish conflict, and recovers from interrupted mid-asset commit on overwrite:false retry", async () => {
    const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r4-imp-"));
    try {
      const legacyRoot = NodePath.join(fakeHome, ".t3");
      const legacyUserdata = NodePath.join(legacyRoot, "userdata");
      const legacyTunnel = NodePath.join(legacyRoot, "tunnel");
      NodeFS.mkdirSync(legacyUserdata, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(legacyTunnel, "bin"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(legacyTunnel, "config"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(legacyTunnel, "logs"), { recursive: true });

      const hy2Original = "server: r4.example.com:443\nauth: r4-pw\n";
      const frpcOriginal = 'serverAddr = "127.0.0.1"\n';
      const binOriginal = "MZ-fake-bin";
      const settingsOriginal = JSON.stringify({
        externalTunnel: {
          enabled: true,
          entryPath: NodePath.join(legacyTunnel, "t3-tunnel.ps1"),
          healthUrl: "https://r4.example.com/.well-known/t3/environment",
        },
      });
      NodeFS.writeFileSync(NodePath.join(legacyTunnel, "config", "hysteria.yaml"), hy2Original);
      NodeFS.writeFileSync(NodePath.join(legacyTunnel, "config", "frpc.toml"), frpcOriginal);
      NodeFS.writeFileSync(NodePath.join(legacyTunnel, "bin", "hysteria.exe"), binOriginal);
      NodeFS.writeFileSync(NodePath.join(legacyUserdata, "settings.json"), settingsOriginal);
      const snapshotSource = () => ({
        hy2: NodeFS.readFileSync(NodePath.join(legacyTunnel, "config", "hysteria.yaml"), "utf8"),
        frpc: NodeFS.readFileSync(NodePath.join(legacyTunnel, "config", "frpc.toml"), "utf8"),
        bin: NodeFS.readFileSync(NodePath.join(legacyTunnel, "bin", "hysteria.exe"), "utf8"),
        settings: NodeFS.readFileSync(NodePath.join(legacyUserdata, "settings.json"), "utf8"),
      });
      const sourceBefore = snapshotSource();

      // 1) Finding 5a: Symlink at one of the 8 derived target log paths (logs/ssh-fwd.err.log) rejected BEFORE first mkdirSync!
      const badTargetRoot = NodePath.join(fakeHome, ".cobyte-r4-log-target");
      const badTargetUserdata = NodePath.join(badTargetRoot, "userdata");
      const badTargetLogs = NodePath.join(badTargetRoot, "tunnel", "logs");
      const outsideTargetFile = NodePath.join(fakeHome, "outside-log.txt");
      NodeFS.writeFileSync(outsideTargetFile, "untouched", "utf8");
      NodeFS.mkdirSync(badTargetLogs, { recursive: true });
      const badTargetLogLink = NodePath.join(badTargetLogs, "ssh-fwd.err.log");
      NodeFS.symlinkSync(outsideTargetFile, badTargetLogLink, "file");
      try {
        expect(NodeFS.existsSync(badTargetUserdata)).toBe(false);
        await expect(
          runLegacyReadOnlyImport({
            sourceBaseDir: legacyRoot,
            sourceBrand: "t3",
            targetStateDir: badTargetUserdata,
            categories: ["settings"],
            overwrite: true,
          }),
        ).rejects.toThrow(/symbolic link|reparse|escapes/i);
        expect(NodeFS.existsSync(badTargetUserdata)).toBe(false);
      } finally {
        NodeFS.unlinkSync(badTargetLogLink);
      }

      // 2) Finding 5b: Symlinked log file in source tunnel/logs rejected BEFORE first mkdirSync!
      const badSrcLogLink = NodePath.join(legacyTunnel, "logs", "frpc.err.log");
      NodeFS.symlinkSync(outsideTargetFile, badSrcLogLink, "file");
      const srcLinkTargetUserdata = NodePath.join(fakeHome, ".cobyte-r4-src-log", "userdata");
      try {
        await expect(
          runLegacyReadOnlyImport({
            sourceBaseDir: legacyRoot,
            sourceBrand: "t3",
            targetStateDir: srcLinkTargetUserdata,
            categories: ["settings"],
            overwrite: true,
          }),
        ).rejects.toThrow(/source log.*symlink/i);
        expect(NodeFS.existsSync(srcLinkTargetUserdata)).toBe(false);
      } finally {
        NodeFS.unlinkSync(badSrcLogLink);
      }

      // 3) Finding 6a: Failure at settings staging leaves 0 target settings/tunnel files written.
      const failSettingsUserdata = NodePath.join(fakeHome, ".cobyte-r4-fail-s", "userdata");
      const failSettingsTunnel = NodePath.join(fakeHome, ".cobyte-r4-fail-s", "tunnel");
      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: legacyRoot,
          sourceBrand: "t3",
          targetStateDir: failSettingsUserdata,
          categories: ["settings"],
          overwrite: false,
          failureInjection: (stage) => {
            if (stage === "before_settings_stage") throw new Error("injected-settings-stage");
          },
        }),
      ).rejects.toThrow("injected-settings-stage");
      expect(NodeFS.existsSync(NodePath.join(failSettingsUserdata, "settings.json"))).toBe(false);
      expect(NodeFS.existsSync(failSettingsTunnel)).toBe(false);

      // 4) Finding 6b: Failure at asset staging leaves 0 target settings/tunnel files written.
      const failAssetUserdata = NodePath.join(fakeHome, ".cobyte-r4-fail-a", "userdata");
      const failAssetTunnel = NodePath.join(fakeHome, ".cobyte-r4-fail-a", "tunnel");
      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: legacyRoot,
          sourceBrand: "t3",
          targetStateDir: failAssetUserdata,
          categories: ["settings"],
          overwrite: false,
          failureInjection: (stage) => {
            if (stage === "before_asset_stage") throw new Error("injected-asset-stage");
          },
        }),
      ).rejects.toThrow("injected-asset-stage");
      expect(NodeFS.existsSync(NodePath.join(failAssetUserdata, "settings.json"))).toBe(false);
      expect(NodeFS.existsSync(failAssetTunnel)).toBe(false);

      // 5) Finding 6c: Raced publish EEXIST conflict commits 0 tunnel assets and preserves existing settings.json!
      const conflictRoot = NodePath.join(fakeHome, ".cobyte-r4-conflict");
      const conflictUserdata = NodePath.join(conflictRoot, "userdata");
      const conflictTunnel = NodePath.join(conflictRoot, "tunnel");
      const winnerSettings = JSON.stringify({ theme: "external-race-winner" });
      const conflictReport = await runLegacyReadOnlyImport({
        sourceBaseDir: legacyRoot,
        sourceBrand: "t3",
        targetStateDir: conflictUserdata,
        categories: ["settings"],
        overwrite: false,
        failureInjection: (stage, detail) => {
          if (stage === "before_settings_publish" && detail) {
            NodeFS.writeFileSync(detail, winnerSettings, "utf8");
          }
        },
      });
      expect(conflictReport.outcomes[0]?.status).toBe("skipped-exists");
      expect(conflictReport.outcomes[0]?.filesCopied).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(conflictUserdata, "settings.json"), "utf8")).toBe(
        winnerSettings,
      );
      expect(NodeFS.existsSync(conflictTunnel)).toBe(false);
      expect(
        NodeFS.existsSync(NodePath.join(conflictUserdata, ".tunnel-import-pending.json")),
      ).toBe(false);

      // 6) Finding 6d: Interrupted mid-asset commit leaves `.tunnel-import-pending.json`, and retry with
      //    `overwrite: false` recovers completely and cleans up `.tunnel-import-pending.json`!
      const retryRoot = NodePath.join(fakeHome, ".cobyte-r4-retry");
      const retryUserdata = NodePath.join(retryRoot, "userdata");
      const retryTunnel = NodePath.join(retryRoot, "tunnel");
      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: legacyRoot,
          sourceBrand: "t3",
          targetStateDir: retryUserdata,
          categories: ["settings"],
          overwrite: false,
          failureInjection: (stage) => {
            if (stage === "mid_asset_commit") throw new Error("injected-mid-commit-crash");
          },
        }),
      ).rejects.toThrow("injected-mid-commit-crash");
      expect(NodeFS.existsSync(NodePath.join(retryUserdata, "settings.json"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(retryUserdata, ".tunnel-import-pending.json"))).toBe(
        true,
      );
      // Kernel-released .import.lock is released immediately after failure (acquirable without blocking)!
      const postFailLock = await acquireKernelExclusiveFileLock(
        NodePath.join(retryUserdata, ".import.lock"),
        { timeoutMs: 1000, createDirIfMissing: false },
      );
      await postFailLock.release();

      // Now retry with overwrite: false -> must recover cleanly!
      const retryReport = await runLegacyReadOnlyImport({
        sourceBaseDir: legacyRoot,
        sourceBrand: "t3",
        targetStateDir: retryUserdata,
        categories: ["settings"],
        overwrite: false,
      });
      expect(retryReport.outcomes[0]?.status).toBe("imported");
      expect(NodeFS.existsSync(NodePath.join(retryUserdata, "settings.json"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(retryUserdata, ".tunnel-import-pending.json"))).toBe(
        false,
      );
      expect(NodeFS.existsSync(NodePath.join(retryTunnel, "config", "hysteria.yaml"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(retryTunnel, "config", "frpc.toml"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(retryTunnel, "tunnel-meta.json"))).toBe(true);
      const recoveredSettings = JSON.parse(
        NodeFS.readFileSync(NodePath.join(retryUserdata, "settings.json"), "utf8"),
      ) as {
        readonly externalTunnel: {
          readonly healthUrl: string;
          readonly allowLegacyHealthFallback?: boolean;
        };
      };
      expect(recoveredSettings.externalTunnel.healthUrl).toBe(
        "https://r4.example.com/.well-known/cobyte/environment",
      );
      expect(recoveredSettings.externalTunnel.allowLegacyHealthFallback).toBe(true);

      // Legacy source snapshot must remain 100% unchanged throughout all failure/retry scenarios!
      expect(snapshotSource()).toEqual(sourceBefore);
    } finally {
      NodeFS.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("Round-5 Items 5, 8, 9: kernel-released .import.lock across killed subprocess, validated transaction journal with canonicalSourceRoot + per-asset SHA-256 rollback, and leading-dash sshTarget rejection", async () => {
    const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-r5-importer-"));
    try {
      const legacyRootA = NodePath.join(fakeHome, ".t3-a");
      const legacyUserdataA = NodePath.join(legacyRootA, "userdata");
      const legacyTunnelA = NodePath.join(legacyRootA, "tunnel");
      NodeFS.mkdirSync(NodePath.join(legacyTunnelA, "bin"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(legacyTunnelA, "config"), { recursive: true });
      NodeFS.mkdirSync(legacyUserdataA, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(legacyUserdataA, "settings.json"),
        JSON.stringify({
          theme: "dark",
          externalTunnel: {
            enabled: true,
            entryPath: NodePath.join(legacyTunnelA, "t3-tunnel.ps1"),
            healthUrl: "https://r5a.example.com/.well-known/t3/environment",
          },
        }),
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(legacyTunnelA, "config", "hysteria.yaml"),
        "server: vps-a:443\n",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(legacyTunnelA, "config", "frpc.toml"),
        'serverAddr = "127.0.0.1"\n',
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(legacyTunnelA, "t3-tunnel.ps1"),
        `$DefaultMode = "ssh"\n$DefaultRemotePort = 3773\n$DefaultLocalPort = 3773\n$DefaultSshTarget = 'sv-us-01'\n`,
        "utf8",
      );

      // Item 5: Leading-dash sshTarget in legacy launcher script MUST be rejected.
      const badSshLegacyRoot = NodePath.join(fakeHome, ".t3-bad-ssh");
      NodeFS.mkdirSync(NodePath.join(badSshLegacyRoot, "userdata"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(badSshLegacyRoot, "tunnel", "config"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(badSshLegacyRoot, "userdata", "settings.json"),
        JSON.stringify({
          externalTunnel: {
            enabled: true,
            entryPath: NodePath.join(badSshLegacyRoot, "tunnel", "t3-tunnel.ps1"),
          },
        }),
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(badSshLegacyRoot, "tunnel", "config", "hysteria.yaml"),
        "server: vps:443\n",
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(badSshLegacyRoot, "tunnel", "t3-tunnel.ps1"),
        `$DefaultSshTarget = '-oProxyCommand=calc'\n`,
        "utf8",
      );
      const badSshTargetUserdata = NodePath.join(fakeHome, ".cobyte-bad-ssh", "userdata");
      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: badSshLegacyRoot,
          sourceBrand: "t3",
          targetStateDir: badSshTargetUserdata,
          categories: ["settings"],
          overwrite: false,
        }),
      ).rejects.toThrow(/sshTarget/i);
      expect(NodeFS.existsSync(NodePath.join(badSshTargetUserdata, "settings.json"))).toBe(false);

      // Item 8: Real killed child subprocess releases kernel `.import.lock` immediately.
      const killLockRoot = NodePath.join(fakeHome, ".cobyte-kill-lock");
      const killLockUserdata = NodePath.join(killLockRoot, "userdata");
      const killLockPath = NodePath.join(killLockUserdata, ".import.lock");
      NodeFS.mkdirSync(killLockUserdata, { recursive: true });

      const isWin = NodePath.sep === "\\";
      const holderScript = isWin
        ? [
            'const fs = require("node:fs");',
            "const fd = fs.openSync(process.argv[1], fs.constants.O_CREAT | fs.constants.O_RDWR | 0x10000000);",
            'process.stdout.write("LOCKED\\n");',
            "setTimeout(() => { fs.closeSync(fd); }, 60000);",
          ].join("\n")
        : [
            "import fcntl, os, sys, time",
            "fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)",
            "fcntl.flock(fd, fcntl.LOCK_EX)",
            "sys.stdout.write('LOCKED\\n'); sys.stdout.flush()",
            "time.sleep(60)",
          ].join("\n");

      const holderChild = isWin
        ? NodeChildProcess.spawn(process.execPath, ["-e", holderScript, killLockPath], {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          })
        : NodeChildProcess.spawn("python3", ["-c", holderScript, killLockPath], {
            stdio: ["ignore", "pipe", "pipe"],
          });

      try {
        let lockedBuf = "";
        let earlyExit: number | null = null;
        holderChild.stdout?.on("data", (d: Buffer) => {
          lockedBuf += d.toString("utf8");
        });
        holderChild.once("exit", (code) => {
          earlyExit = code ?? -1;
        });
        await expect
          .poll(
            () => {
              if (earlyExit !== null && !lockedBuf.includes("LOCKED")) {
                throw new Error(`Lock holder exited early (${earlyExit})`);
              }
              return lockedBuf.includes("LOCKED");
            },
            { timeout: 10_000, interval: 50 },
          )
          .toBe(true);

        // While live holder holds `.import.lock`, concurrent acquisition MUST contend/time out!
        await expect(
          acquireKernelExclusiveFileLock(killLockPath, {
            timeoutMs: 120,
            createDirIfMissing: false,
          }),
        ).rejects.toThrow(/Timed out/i);

        // Force-kill holder (SIGKILL / TerminateProcess) — `.import.lock` file remains on disk,
        // but OS kernel MUST release the exclusive lock immediately!
        holderChild.kill("SIGKILL");
        await new Promise<void>((resolve) => {
          if (holderChild.exitCode !== null) {
            resolve();
            return;
          }
          holderChild.once("exit", () => resolve());
        });

        // Subsequent importer run MUST acquire `.import.lock` cleanly without EEXIST!
        const afterKillReport = await runLegacyReadOnlyImport({
          sourceBaseDir: legacyRootA,
          sourceBrand: "t3",
          targetStateDir: killLockUserdata,
          categories: ["settings"],
          overwrite: false,
        });
        expect(afterKillReport.outcomes[0]?.status).toBe("imported");
        expect(NodeFS.existsSync(NodePath.join(killLockUserdata, "settings.json"))).toBe(true);
      } finally {
        try {
          holderChild.kill("SIGKILL");
        } catch {
          // ignore
        }
      }

      // Item 9a: Corrupted journal & mismatched canonicalSourceRoot throw without modifying ANY target file.
      const badJournalRoot = NodePath.join(fakeHome, ".cobyte-bad-journal");
      const badJournalUserdata = NodePath.join(badJournalRoot, "userdata");
      const badJournalTunnel = NodePath.join(badJournalRoot, "tunnel");
      NodeFS.mkdirSync(badJournalUserdata, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(badJournalUserdata, ".tunnel-import-pending.json"),
        '{"version":1,"broken":true}',
        "utf8",
      );
      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: legacyRootA,
          sourceBrand: "t3",
          targetStateDir: badJournalUserdata,
          categories: ["settings"],
          overwrite: false,
        }),
      ).rejects.toThrow(/Corrupted tunnel import pending journal/i);
      expect(NodeFS.existsSync(NodePath.join(badJournalUserdata, "settings.json"))).toBe(false);
      expect(NodeFS.existsSync(badJournalTunnel)).toBe(false);

      // Mismatched canonicalSourceRoot:
      NodeFS.writeFileSync(
        NodePath.join(badJournalUserdata, ".tunnel-import-pending.json"),
        JSON.stringify({
          version: 1,
          transactionId: "tx-other",
          canonicalSourceRoot: NodePath.join(fakeHome, "different-source-root"),
          expectedAssets: {},
          createdAssets: [],
        }),
        "utf8",
      );
      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: legacyRootA,
          sourceBrand: "t3",
          targetStateDir: badJournalUserdata,
          categories: ["settings"],
          overwrite: false,
        }),
      ).rejects.toThrow(/different|source root|conflict/i);
      expect(NodeFS.existsSync(NodePath.join(badJournalUserdata, "settings.json"))).toBe(false);
      expect(NodeFS.existsSync(badJournalTunnel)).toBe(false);

      // Item 9b: Recovery conflict with unrelated/modified target file rolls back ONLY digest-verified createdAssets.
      const recConflictRoot = NodePath.join(fakeHome, ".cobyte-rec-conflict");
      const recConflictUserdata = NodePath.join(recConflictRoot, "userdata");
      const recConflictTunnel = NodePath.join(recConflictRoot, "tunnel");
      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: legacyRootA,
          sourceBrand: "t3",
          targetStateDir: recConflictUserdata,
          categories: ["settings"],
          overwrite: false,
          failureInjection: (stage) => {
            if (stage === "mid_asset_commit") throw new Error("crash-mid-commit");
          },
        }),
      ).rejects.toThrow("crash-mid-commit");

      const journalBefore = JSON.parse(
        NodeFS.readFileSync(
          NodePath.join(recConflictUserdata, ".tunnel-import-pending.json"),
          "utf8",
        ),
      ) as {
        readonly version: number;
        readonly transactionId: string;
        readonly canonicalSourceRoot: string;
        readonly expectedAssets: Record<string, { readonly sha256: string }>;
        readonly createdAssets: ReadonlyArray<string>;
      };
      expect(journalBefore.version).toBe(1);
      expect(journalBefore.createdAssets.length).toBeGreaterThan(0);

      // Place an unrelated user file at a NOT-yet-created target path (tunnel-meta.json) before retry!
      const unrelatedMetaPath = NodePath.join(recConflictTunnel, "tunnel-meta.json");
      const unrelatedContent = '{"user":"do-not-overwrite-or-delete"}';
      NodeFS.writeFileSync(unrelatedMetaPath, unrelatedContent, "utf8");

      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: legacyRootA,
          sourceBrand: "t3",
          targetStateDir: recConflictUserdata,
          categories: ["settings"],
          overwrite: false,
        }),
      ).rejects.toThrow(/conflict/i);

      // Unrelated file MUST remain 100% untouched; digest-verified createdAssets MUST be rolled back;
      // settings.json MUST NOT be published; journal MUST be cleaned!
      expect(NodeFS.readFileSync(unrelatedMetaPath, "utf8")).toBe(unrelatedContent);
      for (const createdRel of journalBefore.createdAssets) {
        expect(NodeFS.existsSync(NodePath.join(recConflictTunnel, ...createdRel.split("/")))).toBe(
          false,
        );
      }
      expect(NodeFS.existsSync(NodePath.join(recConflictUserdata, "settings.json"))).toBe(false);
      expect(
        NodeFS.existsSync(NodePath.join(recConflictUserdata, ".tunnel-import-pending.json")),
      ).toBe(false);

      // Item 9c: First-time overwrite:false mid-commit EEXIST rolls back ONLY digest-verified createdAssets.
      const raceFileRoot = NodePath.join(fakeHome, ".cobyte-race-file");
      const raceFileUserdata = NodePath.join(raceFileRoot, "userdata");
      const raceFileTunnel = NodePath.join(raceFileRoot, "tunnel");
      let racedTargetPath = "";
      await expect(
        runLegacyReadOnlyImport({
          sourceBaseDir: legacyRootA,
          sourceBrand: "t3",
          targetStateDir: raceFileUserdata,
          categories: ["settings"],
          overwrite: false,
          failureInjection: (stage, detail) => {
            if (stage === "mid_asset_commit" && detail && !racedTargetPath) {
              racedTargetPath = NodePath.join(raceFileTunnel, ...detail.split("/"));
              NodeFS.mkdirSync(NodePath.dirname(racedTargetPath), { recursive: true });
              NodeFS.writeFileSync(racedTargetPath, "external-raced-file", "utf8");
            }
          },
        }),
      ).rejects.toThrow(/conflict/i);
      expect(racedTargetPath.length).toBeGreaterThan(0);
      expect(NodeFS.readFileSync(racedTargetPath, "utf8")).toBe("external-raced-file");
      expect(NodeFS.existsSync(NodePath.join(raceFileUserdata, "settings.json"))).toBe(false);
      expect(
        NodeFS.existsSync(NodePath.join(raceFileUserdata, ".tunnel-import-pending.json")),
      ).toBe(false);
    } finally {
      NodeFS.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
