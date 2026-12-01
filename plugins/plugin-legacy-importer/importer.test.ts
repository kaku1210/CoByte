// @effect-diagnostics nodeBuiltinImport:off -- Importer tests construct isolated temp trees and WAL SQLite fixtures.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, expect, it } from "vite-plus/test";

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
});
