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

export type RemoteDeviceAccess = "read" | "chat" | "full";

export type RemoteControlAction =
  | { readonly action: "status" | "enable" | "pause" | "invite" | "diagnostics" }
  | {
      readonly action: "configure-relay";
      readonly relayUrl: string | null;
      readonly hostToken?: string;
      readonly clearHostToken?: boolean;
    }
  | {
      readonly action: "configure-lan-direct";
      readonly enabled: boolean;
    }
  | {
      readonly action: "configure-apns";
      readonly enabled: boolean;
      readonly teamId?: string | null;
      readonly keyId?: string | null;
      readonly bundleId?: string | null;
      readonly environment?: "production" | "sandbox";
      readonly privateKeyPem?: string;
      readonly clearPrivateKey?: boolean;
    }
  | { readonly action: "test-apns"; readonly deviceId?: string }
  | { readonly action: "kick"; readonly deviceId: string }
  | {
      readonly action: "set-access";
      readonly deviceId: string;
      readonly access: RemoteDeviceAccess;
    }
  | {
      readonly action: "confirm";
      readonly deviceId: string;
      readonly sas: string;
      readonly access: RemoteDeviceAccess;
    };

export const RemoteControlLanDirectStatus = Schema.Struct({
  enabled: Schema.Boolean,
  candidateWindowSeconds: Schema.Number,
  endpointCount: Schema.Number,
  fingerprint: Schema.NullOr(Schema.String),
});
export type RemoteControlLanDirectStatus = typeof RemoteControlLanDirectStatus.Type;

export const RemoteControlApnsStatus = Schema.Struct({
  enabled: Schema.Boolean,
  configured: Schema.Boolean,
  hasPrivateKey: Schema.Boolean,
  environment: Schema.Literals(["production", "sandbox"]),
  teamId: Schema.NullOr(Schema.String),
  keyId: Schema.NullOr(Schema.String),
  bundleId: Schema.NullOr(Schema.String),
  registeredDeviceCount: Schema.Number,
  invalidTokenDeviceCount: Schema.Number,
});
export type RemoteControlApnsStatus = typeof RemoteControlApnsStatus.Type;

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
  lanDirect: Schema.optionalKey(RemoteControlLanDirectStatus),
  apns: Schema.optionalKey(RemoteControlApnsStatus),
  host: Schema.optionalKey(RemoteControlHostInfo),
  devices: Schema.Array(
    Schema.Struct({
      deviceId: Schema.String,
      state: Schema.Literals(["pending", "paired"]),
      lastSeen: Schema.Number,
      streaming: Schema.optionalKey(Schema.Boolean),
      access: Schema.optionalKey(Schema.Literals(["read", "chat", "full"])),
      sas: Schema.optionalKey(Schema.String),
      pushTokenStatus: Schema.optionalKey(
        Schema.Literals(["registered", "push_token_invalid", "none"]),
      ),
    }),
  ),
});
export type RemoteControlStatus = typeof RemoteControlStatus.Type;

export const RemoteControlApnsTestDelivery = Schema.Struct({
  deviceId: Schema.String,
  ok: Schema.Boolean,
  status: Schema.Number,
  invalidToken: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});
export type RemoteControlApnsTestDelivery = typeof RemoteControlApnsTestDelivery.Type;

export const RemoteControlApnsTestResult = Schema.Struct({
  ok: Schema.Boolean,
  attempted: Schema.Number,
  delivered: Schema.Number,
  results: Schema.Array(RemoteControlApnsTestDelivery),
});
export type RemoteControlApnsTestResult = typeof RemoteControlApnsTestResult.Type;

export const RemoteControlInvitation = Schema.Struct({
  clientOrigin: Schema.NullOr(Schema.String),
  fragment: Schema.String,
});

const RemoteDiagnosticTransportKindSchema = Schema.Literals([
  "lan-direct",
  "go-relay",
  "cloudflare-relay",
  "tailscale",
]);
export type RemoteDiagnosticTransportKind = typeof RemoteDiagnosticTransportKindSchema.Type;

const RemoteDiagnosticChannelStatusSchema = Schema.Literals([
  "ready",
  "degraded",
  "unreachable",
  "unconfigured",
  "unavailable",
]);
export type RemoteDiagnosticChannelStatus = typeof RemoteDiagnosticChannelStatusSchema.Type;

const RemoteDiagnosticTransportCheckSchema = Schema.Struct({
  kind: RemoteDiagnosticTransportKindSchema,
  configured: Schema.Boolean,
  reachable: Schema.Boolean,
  status: RemoteDiagnosticChannelStatusSchema,
  endpoint: Schema.NullOr(Schema.String),
  rttMs: Schema.NullOr(Schema.Number),
  tlsRequired: Schema.Boolean,
  originPolicyCompliant: Schema.Boolean,
  wssHandshakeCompliant: Schema.NullOr(Schema.Boolean),
  detail: Schema.optionalKey(Schema.String),
});
export type RemoteDiagnosticTransportCheck = typeof RemoteDiagnosticTransportCheckSchema.Type;

const RemoteDiagnosticSecurityStatusSchema = Schema.Struct({
  e2eeReady: Schema.Boolean,
  popReady: Schema.Boolean,
  killSwitchReady: Schema.Boolean,
  originPolicyCompliant: Schema.Boolean,
  egressGuardEnforced: Schema.Boolean,
  zeroPlaintextSecrets: Schema.Literal(true),
});
export type RemoteDiagnosticSecurityStatus = typeof RemoteDiagnosticSecurityStatusSchema.Type;

export const RemoteControlDiagnostics = Schema.Struct({
  checkedAt: Schema.Number,
  gatewayEnabled: Schema.Boolean,
  activeTunnelCount: Schema.Number,
  pairedDeviceCount: Schema.Number,
  pendingDeviceCount: Schema.Number,
  activeStreamCount: Schema.Number,
  security: RemoteDiagnosticSecurityStatusSchema,
  transports: Schema.Array(RemoteDiagnosticTransportCheckSchema),
});
export type RemoteControlDiagnostics = typeof RemoteControlDiagnostics.Type;
