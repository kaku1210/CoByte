import type { RelayManagedEndpointRuntimeConfig } from "@cobyte/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

export interface ConnectorFacts {
  readonly pid: number;
  readonly readyConnections: number | null;
  /** The public tunnel hostname from the remote config cloudflared receives once it connects. */
  readonly hostname: string | null;
  /** The local origin that remote config routes the public hostname to. */
  readonly origin: string | null;
  readonly protocol: string | null;
}

// Historical connector logs remain available to the local triage command.
export const RELAY_CLIENT_LOG_FILE = "relay-client.ndjson";

export class CloudManagedEndpointRuntime extends Context.Service<
  CloudManagedEndpointRuntime,
  {
    readonly inspectConnector: Effect.Effect<ConnectorFacts | null>;
    readonly recoveryRequests: Stream.Stream<RelayManagedEndpointRuntimeConfig>;
    readonly requestRecovery: (config: RelayManagedEndpointRuntimeConfig) => Effect.Effect<void>;
  }
>()("cobyte/cloud/ManagedEndpointRuntime/CloudManagedEndpointRuntime") {}

export const layer = Layer.succeed(
  CloudManagedEndpointRuntime,
  CloudManagedEndpointRuntime.of({
    inspectConnector: Effect.succeed(null),
    recoveryRequests: Stream.empty,
    requestRecovery: Effect.fn("CloudManagedEndpointRuntime.requestRecovery")(() => Effect.void),
  }),
);
