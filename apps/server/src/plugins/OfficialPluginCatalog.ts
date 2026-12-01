// @effect-diagnostics nodeBuiltinImport:off -- Local immutable release resources establish the catalog trust root.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Kernel from "@cobyte/plugin-kernel";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const decodeEnvelopeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export const readOfficialCatalog = Effect.fn("OfficialPluginCatalog.read")(function* (
  directory: string,
) {
  const readResource = (name: string) =>
    Effect.try({
      try: () => NodeFS.readFileSync(NodePath.join(directory, name), "utf8"),
      catch: (cause) =>
        new Kernel.PluginInstallerError({
          code: "io_error",
          message: "Cannot read registry resource " + name,
          cause,
        }),
    });
  const raw = yield* readResource("registry.json");
  const envelope = yield* decodeEnvelopeJson(raw);
  const signed = yield* Kernel.decodeSignedPluginRegistryEnvelope(envelope);
  const publicKey = yield* readResource("registry-public.pem");
  return yield* Kernel.verifySignedPluginRegistry(signed, { [signed.keyId]: publicKey });
});

export function isAuthenticInstallation(root: string, expectedDigest: string | undefined): boolean {
  if (!expectedDigest) return false;
  try {
    return Kernel.installedTreeDigest(root) === expectedDigest;
  } catch {
    return false;
  }
}
