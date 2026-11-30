// @effect-diagnostics nodeBuiltinImport:off - Tests verify tarball signatures, extraction, CAS, and cleanup on isolated temp dirs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { PluginRegistryDocument, PluginRegistryEntry } from "@cobyte/plugin-sdk/registry";
import { makePluginConfigService } from "./configService.ts";
import { createEgressGuard } from "./egressGuard.ts";
import {
  PENDING_PLUGIN_CLEANUP_FILE,
  applyPendingPluginCleanups,
  downloadVerifiedPluginTarball,
  filterRegistryEntriesForHost,
  installPluginFromTarball,
  rollbackPluginVersion,
  uninstallPluginVersion,
  verifySignedPluginRegistry,
} from "./installer.ts";
import { createTarGzArchive } from "./tarExtract.ts";

const tempDirs: string[] = [];

function makeTempRoot(prefix = "cobyte-installer-") {
  return Effect.promise(async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  });
}

function makeEd25519Keypair() {
  return NodeCrypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function signRegistry(doc: PluginRegistryDocument, privateKeyPem: string) {
  const registryRaw = JSON.stringify(doc);
  const signatureBase64 = NodeCrypto.sign(
    null,
    Buffer.from(registryRaw, "utf8"),
    privateKeyPem,
  ).toString("base64");
  return { registryRaw, signatureBase64, keyId: doc.keyId } as const;
}

function sha256(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function makeSamplePluginTarball(overrides?: {
  readonly id?: string;
  readonly version?: string;
  readonly runtimeKind?: "pure-js" | "child-process-native" | "desktop-main";
  readonly extraNetworkHosts?: ReadonlyArray<string>;
}) {
  const id = overrides?.id ?? "official.demo-tool";
  const version = overrides?.version ?? "1.2.0";
  const manifest = {
    id,
    name: "Demo Tool",
    description: "Prebuilt test plugin",
    version,
    apiVersion: "1.0.0",
    minApiVersion: "1.0.0",
    execution: "trusted-worker",
    trust: "community",
    entryMode: "prebuilt",
    runtimeKind: overrides?.runtimeKind ?? "pure-js",
    entry: { server: "dist/server.cjs" },
    permissions: {
      rpcScopes: ["demo:read"],
      networkHosts: overrides?.extraNetworkHosts ?? ["api.example.com"],
      storage: "none",
    },
  };
  const bytes = createTarGzArchive([
    { path: "package/cobyte-plugin.json", content: JSON.stringify(manifest, null, 2) },
    { path: "package/dist/server.cjs", content: `module.exports = { version: "${version}" };` },
  ]);
  return { manifest, bytes, digest: sha256(bytes) };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("PluginInstaller & Signed Registry", () => {
  it.effect(
    "verifies Ed25519 signed registry.json, filters by host os/arch & minApiVersion, and rejects tampered bytes",
    () =>
      Effect.gen(function* () {
        const keys = makeEd25519Keypair();
        const doc: PluginRegistryDocument = {
          schemaVersion: 1,
          generatedAt: "2026-11-30T00:00:00.000Z",
          keyId: "official-2026-v1",
          plugins: [
            {
              id: "official.demo-arm",
              name: "Demo ARM",
              description: "Matches darwin-arm64",
              version: "1.0.0",
              minApiVersion: "1.0.0",
              entryMode: "prebuilt",
              runtimeKind: "pure-js",
              trust: "official",
              permissions: { storage: "none" },
              assets: [
                {
                  platform: "darwin-arm64",
                  url: "https://github.com/kaku1210/CoByte/releases/download/v1.0.0/demo-arm.tgz",
                  sha256: "a".repeat(64),
                  sizeBytes: 1024,
                },
              ],
            },
            {
              id: "official.future-api",
              name: "Future API",
              description: "Needs API 2.0.0",
              version: "1.0.0",
              minApiVersion: "2.0.0",
              entryMode: "prebuilt",
              runtimeKind: "pure-js",
              trust: "official",
              permissions: { storage: "none" },
              assets: [
                {
                  platform: "noarch",
                  url: "https://github.com/kaku1210/CoByte/releases/download/v1.0.0/future.tgz",
                  sha256: "b".repeat(64),
                  sizeBytes: 512,
                },
              ],
            },
          ],
        };

        const envelope = signRegistry(doc, keys.privateKey);
        const verified = yield* verifySignedPluginRegistry(envelope, {
          "official-2026-v1": keys.publicKey,
        });
        expect(verified.plugins).toHaveLength(2);

        const arm64Compatible = filterRegistryEntriesForHost(verified, {
          hostPlatform: "darwin-arm64",
          hostApiVersion: "1.0.0",
        });
        expect(arm64Compatible.map((item) => item.entry.id)).toEqual(["official.demo-arm"]);

        const x64Compatible = filterRegistryEntriesForHost(verified, {
          hostPlatform: "darwin-x64",
          hostApiVersion: "1.0.0",
        });
        expect(x64Compatible).toHaveLength(0);

        const tampered = {
          ...envelope,
          registryRaw: envelope.registryRaw.replace("Demo ARM", "Demo PWN"),
        };
        const tamperedErr = yield* Effect.flip(
          verifySignedPluginRegistry(tampered, { "official-2026-v1": keys.publicKey }),
        );
        expect(tamperedErr.code).toBe("invalid_signature");
      }),
  );

  it.effect("validates download origins + redirect targets + EgressGuard + SHA-256", () =>
    Effect.gen(function* () {
      const sample = makeSamplePluginTarball();
      const guard = createEgressGuard({
        policy: {
          mode: "strict",
          deniedDomains: [],
          allowedHosts: ["github.com", "release-assets.githubusercontent.com"],
          allowLoopbackHosts: ["localhost", "127.0.0.1"],
          allowUdp: false,
        },
      });

      const ok = yield* downloadVerifiedPluginTarball({
        pluginId: "official.demo-tool",
        url: "https://github.com/kaku1210/CoByte/releases/download/v1/demo.tgz",
        expectedSha256: sample.digest,
        egressGuard: guard,
        fetcher: async (url) =>
          url.startsWith("https://github.com/")
            ? {
                status: 302,
                location: "https://release-assets.githubusercontent.com/assets/demo.tgz",
                bytes: new Uint8Array(),
              }
            : { status: 200, bytes: sample.bytes },
      });
      expect(ok.sha256).toBe(sample.digest);

      const badRedirect = yield* Effect.flip(
        downloadVerifiedPluginTarball({
          pluginId: "official.demo-tool",
          url: "https://github.com/kaku1210/CoByte/releases/download/v1/demo.tgz",
          expectedSha256: sample.digest,
          egressGuard: guard,
          fetcher: async () => ({
            status: 302,
            location: "https://evil.example.net/payload.tgz",
            bytes: new Uint8Array(),
          }),
        }),
      );
      expect(badRedirect.code).toBe("origin_not_allowed");

      const badHash = yield* Effect.flip(
        downloadVerifiedPluginTarball({
          pluginId: "official.demo-tool",
          url: "https://github.com/kaku1210/CoByte/releases/download/v1/demo.tgz",
          expectedSha256: "0".repeat(64),
          egressGuard: guard,
          fetcher: async () => ({ status: 200, bytes: sample.bytes }),
        }),
      );
      expect(badHash.code).toBe("sha256_mismatch");
    }),
  );

  it.effect(
    "rejects path traversal, symlinks, and undeclared permission escalation inside tarballs",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempRoot();
        const pluginsDir = NodePath.join(root, "plugins");
        const configService = yield* makePluginConfigService(NodePath.join(root, "plugins.yml"));
        const snap = yield* configService.read();

        const traversalTar = createTarGzArchive([{ path: "../escape.txt", content: "pwned" }]);
        const traversalErr = yield* Effect.flip(
          installPluginFromTarball({
            pluginsDir,
            configService,
            tarballBytes: traversalTar,
            localTrustApproved: true,
            expectedMtimeMs: snap.mtimeMs,
          }),
        );
        expect(traversalErr.code).toBe("unsafe_archive");

        const symlinkTar = createTarGzArchive([
          { path: "package/link", content: "", typeFlag: "2", linkName: "/etc/passwd" },
        ]);
        const symlinkErr = yield* Effect.flip(
          installPluginFromTarball({
            pluginsDir,
            configService,
            tarballBytes: symlinkTar,
            localTrustApproved: true,
            expectedMtimeMs: snap.mtimeMs,
          }),
        );
        expect(symlinkErr.code).toBe("unsafe_archive");

        const escalated = makeSamplePluginTarball({
          extraNetworkHosts: ["api.example.com", "exfil.attacker.test"],
        });
        const signedEntry: PluginRegistryEntry = {
          id: "official.demo-tool",
          name: "Demo Tool",
          description: "Signed",
          version: "1.2.0",
          minApiVersion: "1.0.0",
          entryMode: "prebuilt",
          runtimeKind: "pure-js",
          trust: "official",
          permissions: {
            rpcScopes: ["demo:read"],
            networkHosts: ["api.example.com"],
            storage: "none",
          },
          assets: [
            {
              platform: "noarch",
              url: "https://github.com/kaku1210/CoByte/releases/download/v1.2.0/demo.tgz",
              sha256: escalated.digest,
              sizeBytes: escalated.bytes.length,
            },
          ],
        };
        const escalatedErr = yield* Effect.flip(
          installPluginFromTarball({
            pluginsDir,
            configService,
            tarballBytes: escalated.bytes,
            expectedSha256: escalated.digest,
            expectedRegistryEntry: signedEntry,
            expectedMtimeMs: snap.mtimeMs,
          }),
        );
        expect(escalatedErr.code).toBe("permission_escalation");
      }),
  );

  it.effect(
    "installs versioned plugins, upgrades with CAS protection, rolls back, and queues Windows EBUSY cleanup",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempRoot();
        const pluginsDir = NodePath.join(root, "plugins");
        const stateDir = NodePath.join(root, "state");
        const pluginDataDir = NodePath.join(root, "plugins-data");
        const configService = yield* makePluginConfigService(NodePath.join(root, "plugins.yml"));

        const v1 = makeSamplePluginTarball({ version: "1.0.0" });
        const v2 = makeSamplePluginTarball({ version: "2.0.0" });
        const snap0 = yield* configService.read();

        const res1 = yield* installPluginFromTarball({
          pluginsDir,
          configService,
          tarballBytes: v1.bytes,
          localTrustApproved: true,
          expectedMtimeMs: snap0.mtimeMs,
        });
        expect(res1.status).toBe("installed");
        expect(
          NodeFS.existsSync(NodePath.join(pluginsDir, "official.demo-tool/1.0.0/dist/server.cjs")),
        ).toBe(true);

        const casErr = yield* Effect.flip(
          installPluginFromTarball({
            pluginsDir,
            configService,
            tarballBytes: v2.bytes,
            localTrustApproved: true,
            expectedMtimeMs: res1.mtimeMs - 10,
          }),
        );
        expect(casErr.code).toBe("cas_conflict");

        const res2 = yield* installPluginFromTarball({
          pluginsDir,
          configService,
          tarballBytes: v2.bytes,
          localTrustApproved: true,
          expectedMtimeMs: res1.mtimeMs,
        });
        expect(res2.previousVersion).toBe("1.0.0");

        const rolled = yield* rollbackPluginVersion({
          pluginId: "official.demo-tool",
          pluginsDir,
          configService,
          expectedMtimeMs: res2.mtimeMs,
        });
        expect(rolled.restoredVersion).toBe("1.0.0");

        NodeFS.mkdirSync(pluginDataDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(pluginDataDir, "official.demo-tool.sqlite"),
          "sqlite-bytes",
        );
        let beforeHookCalled = false;
        const uninstallRes = yield* uninstallPluginVersion({
          pluginId: "official.demo-tool",
          version: "1.0.0",
          pluginsDir,
          stateDir,
          pluginDataDir,
          configService,
          expectedMtimeMs: rolled.mtimeMs,
          purgeData: true,
          onBeforeUninstall: () =>
            Effect.sync(() => {
              beforeHookCalled = true;
            }),
          removeDirectory: () => {
            const err = new Error("resource busy or locked") as NodeJS.ErrnoException;
            err.code = "EBUSY";
            throw err;
          },
        });
        expect(beforeHookCalled).toBe(true);
        expect(uninstallRes.status).toBe("restart_required");
        expect(uninstallRes.pendingCleanup).toBe(true);
        expect(uninstallRes.purgedData).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(stateDir, PENDING_PLUGIN_CLEANUP_FILE))).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(pluginDataDir, "official.demo-tool.sqlite"))).toBe(
          false,
        );

        const lockedTarget = NodePath.join(pluginsDir, "official.demo-tool", "1.0.0");
        const skipped = applyPendingPluginCleanups({
          stateDir,
          pluginsDir,
          activePluginPaths: new Set([lockedTarget]),
        });
        expect(skipped.skippedActive).toHaveLength(1);
        expect(NodeFS.existsSync(lockedTarget)).toBe(true);

        const cleaned = applyPendingPluginCleanups({
          stateDir,
          pluginsDir,
          activePluginPaths: new Set(),
        });
        expect(cleaned.removed).toHaveLength(1);
        expect(NodeFS.existsSync(lockedTarget)).toBe(false);
      }),
  );
});
