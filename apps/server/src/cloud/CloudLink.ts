import type { RelayManagedEndpointRuntimeConfig } from "@cobyte/contracts/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ManagedTunnelRegistrationResult } from "./managedTunnelStartup.ts";

const CLOUD_MINT_NONCE_PREFIX = "cloud-mint-nonce-";
const CLOUD_MINT_JTI_PREFIX = "cloud-mint-jti-";
const CLOUD_HEALTH_NONCE_PREFIX = "cloud-health-nonce-";
const CLOUD_HEALTH_JTI_PREFIX = "cloud-health-jti-";
export const CLOUD_REPLAY_MARKER_PREFIXES = [
  CLOUD_MINT_NONCE_PREFIX,
  CLOUD_MINT_JTI_PREFIX,
  CLOUD_HEALTH_NONCE_PREFIX,
  CLOUD_HEALTH_JTI_PREFIX,
] as const;

// The strict core startup seam still consumes the historical lifecycle contract.
type Unavailable = { readonly _tag: "CloudLinkEndpointUnavailableError" };
type RecoveryOptions = { readonly retryRuntimeFailures?: boolean };

export class CloudLink extends Context.Service<
  CloudLink,
  {
    readonly registerManagedTunnelRecovery: (
      origin: string,
      options?: RecoveryOptions,
    ) => Effect.Effect<ManagedTunnelRegistrationResult, Unavailable>;
    readonly recoverManagedTunnel: (
      origin: string,
      config?: RelayManagedEndpointRuntimeConfig,
      options?: RecoveryOptions,
    ) => Effect.Effect<boolean, Unavailable>;
    readonly startManagedTunnelIfOriginConfirmed: (
      origin: string,
      options?: { readonly requireConfirmedOrigin?: boolean },
    ) => Effect.Effect<boolean, Unavailable>;
    readonly releaseManagedTunnelOnShutdown: () => Effect.Effect<boolean>;
    readonly reconcileDesiredLinkIfStillDesired: (
      origin: string,
    ) => Effect.Effect<"managed" | null, Unavailable>;
  }
>()("cobyte/cloud/CloudLink") {}

export const shouldRetryCloudLink = (_error: unknown) => false;

const unavailable = Effect.fail<Unavailable>({ _tag: "CloudLinkEndpointUnavailableError" });
const inactive = Effect.succeed(false);
const noRegistration = Effect.succeed({ status: "not_linked" } as const);
export const layer = Layer.succeed(
  CloudLink,
  CloudLink.of({
    registerManagedTunnelRecovery: Effect.fn("CloudLink.registerManagedTunnelRecovery")(
      () => noRegistration,
    ),
    recoverManagedTunnel: Effect.fn("CloudLink.recoverManagedTunnel")(() => unavailable),
    startManagedTunnelIfOriginConfirmed: Effect.fn("CloudLink.startManagedTunnelIfOriginConfirmed")(
      () => unavailable,
    ),
    releaseManagedTunnelOnShutdown: Effect.fn("CloudLink.releaseManagedTunnelOnShutdown")(
      () => inactive,
    ),
    reconcileDesiredLinkIfStillDesired: Effect.fn("CloudLink.reconcileDesiredLinkIfStillDesired")(
      () => unavailable,
    ),
  }),
);
