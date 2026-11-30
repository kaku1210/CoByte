import type { ManagedPolicySummary } from "@cobyte/contracts";
import {
  nodeProcessRuntimeAttributes,
  processServiceInstanceId,
} from "@cobyte/shared/observability";
import * as RelayTracing from "@cobyte/shared/relayTracing";

/** Outbound relay tracing export is removed in CoByte; always returns false. */
export const allowedFor = (
  _env: Readonly<Record<string, string | undefined>>,
  _policy: ManagedPolicySummary | undefined,
) => false;

/** Outbound relay tracing export is removed in CoByte; always provides a no-op tracer. */
export const relayLayer = (
  resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  _tracingConfig: RelayTracing.RelayClientTracingConfig | null = null,
) => RelayTracing.layer(null, { ...resource, serviceInstanceId: processServiceInstanceId() });

export const layerHeadlessRelayClient = relayLayer({
  serviceName: "cobyte-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "headless-cli",
});

export const layerServerRelayBroker = relayLayer({
  serviceName: "cobyte-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "environment-server",
  component: "relay-broker",
});
