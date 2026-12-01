import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as OpenApi from "effect/http-api/OpenApi";
import {
  RelayAuthorizationServerMetadata,
  RelayClientApi,
  RelayHealthResponse,
  RelayInternalError,
  RelayProtectedResourceMetadata,
} from "./relay.ts";

export * from "./relay.ts";

const RelayHealthGroup = HttpApiGroup.make("health")
  .add(
    HttpApiEndpoint.get("health", "/health", {
      success: RelayHealthResponse,
      error: RelayInternalError,
    }).annotate(OpenApi.Summary, "Check relay health"),
  )
  .annotate(OpenApi.Description, "Service health and readiness.");

const RelayMetadataGroup = HttpApiGroup.make("metadata")
  .add(
    HttpApiEndpoint.get("authorizationServer", "/.well-known/oauth-authorization-server", {
      success: RelayAuthorizationServerMetadata,
    }).annotate(OpenApi.Summary, "Read OAuth authorization-server metadata"),
    HttpApiEndpoint.get("protectedResource", "/.well-known/oauth-protected-resource", {
      success: RelayProtectedResourceMetadata,
    }).annotate(OpenApi.Summary, "Read OAuth protected-resource metadata"),
  )
  .annotate(OpenApi.Description, "OAuth and DPoP discovery metadata.");

// Path token authenticates; forward raw bytes for signature verification.
// endpointKey is the managed endpoint hash, not the account-linkable environment id.
const RelayHookParams = Schema.Struct({
  endpointKey: Schema.String,
  hookId: Schema.String,
  token: Schema.String,
});
const RELAY_HOOK_PATH = "/v1/hooks/:endpointKey/:hookId/:token";
const relayHookEndpoint = { params: RelayHookParams } as const;
const RelayHooksGroup = HttpApiGroup.make("hooks")
  .add(
    HttpApiEndpoint.post("forwardPost", RELAY_HOOK_PATH, relayHookEndpoint),
    HttpApiEndpoint.put("forwardPut", RELAY_HOOK_PATH, relayHookEndpoint),
    HttpApiEndpoint.patch("forwardPatch", RELAY_HOOK_PATH, relayHookEndpoint),
    HttpApiEndpoint.get("forwardGet", RELAY_HOOK_PATH, relayHookEndpoint),
  )
  .annotate(OpenApi.Description, "Forward webhook requests to an environment.");

export const RelayMobileTelemetrySignal = Schema.Literals(["logs", "metrics", "traces"]);
export type RelayMobileTelemetrySignal = typeof RelayMobileTelemetrySignal.Type;

// expo-observe appends `<easProjectId>/v1/<signal>` to its endpoint URL and cannot send credentials.
const RelayMobileTelemetryParams = Schema.Struct({
  projectId: Schema.String.check(Schema.isGUID()),
  signal: RelayMobileTelemetrySignal,
});
const RelayMobileTelemetryGroup = HttpApiGroup.make("mobileTelemetry")
  .add(
    HttpApiEndpoint.post("ingest", "/v1/mobile/observe/:projectId/v1/:signal", {
      params: RelayMobileTelemetryParams,
    }),
  )
  .annotate(OpenApi.Description, "Receive mobile app telemetry from expo-observe.");

// Clerk signs with Svix headers; the handler reads raw bytes to verify the signature.
const RelayAccountWebhooksGroup = HttpApiGroup.make("accountWebhooks")
  .add(HttpApiEndpoint.post("clerk", "/v1/webhooks/clerk"))
  .annotate(OpenApi.Description, "Receive Clerk account lifecycle events.");

export const RelayApi = HttpApi.make("RelayApi")
  .add(
    RelayHealthGroup,
    RelayMetadataGroup,
    RelayClientApi.groups.mobile,
    RelayClientApi.groups.client,
    RelayClientApi.groups.token,
    RelayClientApi.groups.dpopClient,
    RelayClientApi.groups.server,
    RelayHooksGroup,
    RelayMobileTelemetryGroup,
    RelayAccountWebhooksGroup,
  )
  .annotate(OpenApi.Title, "CoByte Relay API")
  .annotate(OpenApi.Version, "1.0.0")
  .annotate(
    OpenApi.Description,
    "Control-plane API for linking CoByte environments, connecting authorized clients, and publishing agent activity.",
  );
export type RelayApi = typeof RelayApi;
