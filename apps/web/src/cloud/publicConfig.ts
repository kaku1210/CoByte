import { relayIdentityTokenOptions } from "@cobyte/shared/relayAuth";
import * as Schema from "effect/Schema";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("COBYTE_IDENTITY_JWT_TEMPLATE"),
  },
) {
  override get message(): string {
    return `${this.key} is not configured.`;
  }
}

export interface CloudPublicConfig {
  readonly identityPublishableKey: string | null;
  readonly identityJwtTemplate: string | null;
  readonly relayUrl: string | null;
  readonly relayTracing: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

export function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

export function resolveCloudPublicConfig(): CloudPublicConfig {
  return {
    identityPublishableKey: null,
    identityJwtTemplate: null,
    relayUrl: null,
    relayTracing: {
      tracesUrl: null,
      tracesDataset: null,
      tracesToken: null,
    },
  };
}

export function setServerRelayTelemetry(_allowed: boolean | null): void {}

/** Outbound relay tracing export is removed in CoByte; always returns false. */
export function relayTelemetryEnabled(): boolean | null {
  return false;
}

/** Outbound relay tracing export is removed in CoByte; always returns null. */
export function resolveRelayTracingConfig() {
  return null;
}

export function hasCloudPublicConfig(): boolean {
  return false;
}

export function resolveRelayIdentityTokenOptions() {
  const { identityJwtTemplate } = resolveCloudPublicConfig();
  if (!identityJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "COBYTE_IDENTITY_JWT_TEMPLATE" });
  }
  return relayIdentityTokenOptions(identityJwtTemplate);
}
