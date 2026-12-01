import * as Schema from "effect/Schema";

/** Local desktop administration uses the primary loopback origin, never a linked environment. */
export function remoteControlEndpoint(primaryBase: string | URL): URL {
  const endpoint = new URL("/api/remote/control", primaryBase);
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new Error("Remote control administration requires a local desktop backend.");
  }
  return endpoint;
}

export type RemoteControlAction =
  | { readonly action: "status" | "enable" | "pause" | "invite" }
  | { readonly action: "kick"; readonly deviceId: string }
  | {
      readonly action: "confirm";
      readonly deviceId: string;
      readonly sas: string;
      readonly access: "read" | "chat";
    };

export const RemoteControlStatus = Schema.Struct({
  enabled: Schema.Boolean,
  devices: Schema.Array(
    Schema.Struct({
      deviceId: Schema.String,
      state: Schema.Literals(["pending", "paired"]),
      lastSeen: Schema.Number,
      streaming: Schema.optionalKey(Schema.Boolean),
      access: Schema.optionalKey(Schema.Literals(["read", "chat"])),
      sas: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type RemoteControlStatus = typeof RemoteControlStatus.Type;

export const RemoteControlInvitation = Schema.Struct({
  clientOrigin: Schema.NullOr(Schema.String),
  fragment: Schema.String,
});
