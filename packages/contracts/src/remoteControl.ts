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
  | {
      readonly action: "configure-relay";
      readonly relayUrl: string | null;
      readonly hostToken?: string;
      readonly clearHostToken?: boolean;
    }
  | { readonly action: "kick"; readonly deviceId: string }
  | {
      readonly action: "confirm";
      readonly deviceId: string;
      readonly sas: string;
      readonly access: "read" | "chat";
    };

export const RemoteControlRelayStatus = Schema.Struct({
  configured: Schema.Boolean,
  hasHostToken: Schema.Boolean,
  url: Schema.NullOr(Schema.String),
  state: Schema.Literals([
    "disabled",
    "connecting",
    "connected",
    "reconnecting",
    "disconnected",
    "error",
  ]),
  connected: Schema.Boolean,
  lastError: Schema.optionalKey(Schema.String),
});
export type RemoteControlRelayStatus = typeof RemoteControlRelayStatus.Type;

export const RemoteControlHostInfo = Schema.Struct({
  environmentId: Schema.String,
  label: Schema.String,
});
export type RemoteControlHostInfo = typeof RemoteControlHostInfo.Type;

export const RemoteControlStatus = Schema.Struct({
  enabled: Schema.Boolean,
  relay: Schema.optionalKey(RemoteControlRelayStatus),
  host: Schema.optionalKey(RemoteControlHostInfo),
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
