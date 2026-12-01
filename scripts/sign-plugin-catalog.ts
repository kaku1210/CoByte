// @effect-diagnostics nodeBuiltinImport:off -- Release tool signing local distribution artifacts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import { decodePluginManifest } from "@cobyte/plugin-sdk/manifest";
import {
  decodePluginRegistryDocument,
  type PluginRegistryEntry,
  type PluginHostPlatform,
} from "@cobyte/plugin-sdk/registry";
import { readSafeTarGzEntries, archiveTreeDigest } from "@cobyte/plugin-kernel";
import * as DateTime from "effect/DateTime";

const [directory, downloadBase, keyFile] = process.argv.slice(2);
if (!directory || !downloadBase || !keyFile || new URL(downloadBase).protocol !== "https:") {
  throw new Error(
    "Usage: node scripts/sign-plugin-catalog.ts <archives-dir> <https-download-base> <private-key-path|--local-test>",
  );
}
const key =
  keyFile === "--local-test"
    ? NodeCrypto.generateKeyPairSync("ed25519").privateKey
    : NodeCrypto.createPrivateKey(NodeFS.readFileSync(keyFile));
if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 release key.");
const keyId = keyFile === "--local-test" ? "local-test" : "official-release";
const plugins = new Map<string, PluginRegistryEntry>();
for (const file of NodeFS.readdirSync(directory)
  .filter((f) => f.endsWith(".tgz"))
  .sort()) {
  const archive = NodeFS.readFileSync(NodePath.join(directory, file));
  const files = readSafeTarGzEntries(archive, {
    maxFileBytes: 96 * 1024 * 1024,
    maxTotalBytes: 256 * 1024 * 1024,
  });
  const raw = files.find((f) => f.path === "cobyte-plugin.json");
  if (!raw) throw new Error("No manifest in " + file);
  const m = await Effect.runPromise(
    decodePluginManifest(JSON.parse(Buffer.from(raw.bytes).toString())),
  );
  if (m.entryMode !== "prebuilt") throw new Error("Expected a prebuilt plugin: " + file);
  const platform = (file.match(/-(win32|darwin|linux)-(x64|arm64)\.tgz$/)?.[0].slice(1, -4) ??
    "noarch") as PluginHostPlatform;
  const asset = {
    platform,
    url: new URL(encodeURIComponent(file), downloadBase.replace(/\/?$/, "/")).href,
    sha256: NodeCrypto.createHash("sha256").update(archive).digest("hex"),
    treeSha256: archiveTreeDigest(files),
    sizeBytes: archive.length,
  };
  const entry: PluginRegistryEntry = {
    id: m.id,
    name: m.name,
    version: m.version,
    description: m.description ?? m.name,
    minApiVersion: m.minApiVersion ?? m.apiVersion,
    entryMode: "prebuilt",
    runtimeKind: m.runtimeKind ?? "pure-js",
    trust: "official",
    permissions: m.permissions,
    assets: [asset],
  };
  const prior = plugins.get(m.id);
  if (
    prior &&
    (prior.version !== entry.version ||
      prior.assets.some((a) => a.platform === platform) ||
      JSON.stringify(prior.permissions) !== JSON.stringify(m.permissions))
  )
    throw new Error("Conflicting plugin metadata in " + file);
  plugins.set(m.id, prior ? { ...prior, assets: [...prior.assets, asset] } : entry);
}
if (!plugins.size) throw new Error("No plugin archives found in " + directory);
const doc = {
  schemaVersion: 1,
  keyId,
  generatedAt: DateTime.formatIso(await Effect.runPromise(DateTime.now)),
  plugins: [...plugins.values()],
};
await Effect.runPromise(decodePluginRegistryDocument(doc));
const registryRaw = JSON.stringify(doc);
const signatureBase64 = NodeCrypto.sign(null, Buffer.from(registryRaw), key).toString("base64");
NodeFS.writeFileSync(
  NodePath.join(directory, "registry.json"),
  JSON.stringify({ keyId, registryRaw, signatureBase64 }),
);
NodeFS.writeFileSync(
  NodePath.join(directory, "registry-public.pem"),
  NodeCrypto.createPublicKey(key).export({ type: "spki", format: "pem" }),
);
