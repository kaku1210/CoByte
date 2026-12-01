import * as Schema from "effect/Schema";

import {
  PluginClientAssetEntry,
  PluginHookDeclaration,
  PluginRuntimeKind,
  PluginStoragePolicy,
} from "./manifest.ts";

export const PluginHostPlatform = Schema.Literals([
  "win32-x64",
  "win32-arm64",
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "noarch",
]);
export type PluginHostPlatform = typeof PluginHostPlatform.Type;

export const PluginRegistryTrustTier = Schema.Literals(["official", "verified-community"]);
export type PluginRegistryTrustTier = typeof PluginRegistryTrustTier.Type;

export const PluginRegistryAsset = Schema.Struct({
  platform: PluginHostPlatform,
  url: Schema.String,
  sha256: Schema.String,
  sizeBytes: Schema.Number,
  treeSha256: Schema.optionalKey(Schema.String),
});
export type PluginRegistryAsset = typeof PluginRegistryAsset.Type;

export const PluginRegistryEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  version: Schema.String,
  minApiVersion: Schema.String,
  entryMode: Schema.Literals(["prebuilt"]),
  runtimeKind: PluginRuntimeKind,
  trust: PluginRegistryTrustTier,
  defaultEnabled: Schema.optionalKey(Schema.Boolean),
  permissions: Schema.Struct({
    rpcScopes: Schema.optionalKey(Schema.Array(Schema.String)),
    networkHosts: Schema.optionalKey(Schema.Array(Schema.String)),
    secretNamespaces: Schema.optionalKey(Schema.Array(Schema.String)),
    storage: Schema.optionalKey(PluginStoragePolicy),
    hooks: Schema.optionalKey(Schema.Array(PluginHookDeclaration)),
  }),
  assets: Schema.Array(PluginRegistryAsset),
  clientAssets: Schema.optionalKey(Schema.Array(PluginClientAssetEntry)),
});
export type PluginRegistryEntry = typeof PluginRegistryEntry.Type;

export const PluginRegistryDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  generatedAt: Schema.String,
  keyId: Schema.String,
  plugins: Schema.Array(PluginRegistryEntry),
});
export type PluginRegistryDocument = typeof PluginRegistryDocument.Type;

export const SignedPluginRegistryEnvelope = Schema.Struct({
  /** Exact UTF-8 JSON bytes over which the detached Ed25519 signature was computed. */
  registryRaw: Schema.String,
  /** Base64-encoded Ed25519 signature over `registryRaw`. */
  signatureBase64: Schema.String,
  keyId: Schema.String,
});
export type SignedPluginRegistryEnvelope = typeof SignedPluginRegistryEnvelope.Type;

export const decodePluginRegistryDocument = Schema.decodeUnknownEffect(PluginRegistryDocument);
export const decodeSignedPluginRegistryEnvelope = Schema.decodeUnknownEffect(
  SignedPluginRegistryEnvelope,
);

function parseSemverTuple(version: string): readonly [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const;
}

/**
 * Checks whether a host plugin API version satisfies a plugin's `minApiVersion`.
 * Major versions must match (breaking API boundary) and host minor.patch >= min minor.patch.
 */
export function isApiVersionCompatible(hostApiVersion: string, minApiVersion: string): boolean {
  const host = parseSemverTuple(hostApiVersion);
  const min = parseSemverTuple(minApiVersion);
  if (!host || !min) return false;
  if (host[0] !== min[0]) return false;
  if (host[1] !== min[1]) return host[1] > min[1];
  return host[2] >= min[2];
}

export function resolveHostPlatform(
  platform: string,
  arch: string,
): Exclude<PluginHostPlatform, "noarch"> | undefined {
  const key = `${platform}-${arch}`;
  switch (key) {
    case "win32-x64":
    case "win32-arm64":
    case "darwin-arm64":
    case "darwin-x64":
    case "linux-x64":
    case "linux-arm64":
      return key;
    default:
      return undefined;
  }
}

export function selectRegistryAssetForPlatform(
  entry: PluginRegistryEntry,
  hostPlatform: PluginHostPlatform,
): PluginRegistryAsset | undefined {
  return (
    entry.assets.find((asset) => asset.platform === hostPlatform) ??
    entry.assets.find((asset) => asset.platform === "noarch")
  );
}
