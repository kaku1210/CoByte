import { relayIdentityTokenOptions } from "@cobyte/shared/relayAuth";
import { normalizeSecureRelayUrl } from "@cobyte/shared/relayUrl";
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
    identityPublishableKey: trimNonEmpty(
      import.meta.env.VITE_IDENTITY_PUBLISHABLE_KEY as string | undefined,
    ),
    identityJwtTemplate: trimNonEmpty(
      import.meta.env.VITE_IDENTITY_JWT_TEMPLATE as string | undefined,
    ),
    relayUrl: normalizeSecureRelayUrl(
      (import.meta.env.VITE_COBYTE_RELAY_URL as string | undefined) ?? "",
    ),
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
  const config = resolveCloudPublicConfig();
  if (!config.identityPublishableKey || !config.identityJwtTemplate || !config.relayUrl) {
    return false;
  }

  // Electron has its own auth runtime; development keys also support private browser origins.
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !config.identityPublishableKey.startsWith("pk_live_")
  ) {
    return true;
  }

  const domain = trimNonEmpty(import.meta.env.VITE_IDENTITY_DOMAIN);
  if (!domain) return false;
  const { hostname, protocol, port } = window.location;
  return (
    protocol === "https:" && port === "" && (hostname === domain || hostname.endsWith(`.${domain}`))
  );
}

export function resolveRelayIdentityTokenOptions() {
  const { identityJwtTemplate } = resolveCloudPublicConfig();
  if (!identityJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "COBYTE_IDENTITY_JWT_TEMPLATE" });
  }
  return relayIdentityTokenOptions(identityJwtTemplate);
}
