import type { RelayManagedEndpointRuntimeConfig } from "@cobyte/contracts/relay/client";
import * as Option from "effect/Option";

export const CLOUD_MINT_PUBLIC_KEY = "cloud-mint-ed25519-public-key";
export const CLOUD_ENDPOINT_RUNTIME_CONFIG = "cloud-endpoint-runtime-config";
export const RELAY_URL_SECRET = "cloud-relay-url";
export const RELAY_ISSUER_SECRET = "cloud-relay-issuer";
export const RELAY_ENVIRONMENT_CREDENTIAL_SECRET = "cloud-relay-environment-credential";
export const PUBLISH_AGENT_ACTIVITY_SECRET = "cloud-publish-agent-activity";

// The core webhook origin lookup still visits stored tunnel settings on upgrade.
export function decodeRuntimeConfig(
  _stored: string,
): Option.Option<RelayManagedEndpointRuntimeConfig> {
  return Option.none();
}
