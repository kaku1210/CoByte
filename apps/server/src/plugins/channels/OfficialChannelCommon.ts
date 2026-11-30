import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as PluginKernel from "@cobyte/plugin-kernel";
import type { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { assertPluginSecretRefAllowed } from "../../secrets/SecretResolver.ts";
import {
  BotChannelError,
  type BotChannelAllowlistBindFn,
  type BotChannelWebSocketFactory,
  type BotChannelWebSocketLike,
  type BotsThreadBridge,
} from "../BotChannelRouter.ts";
import type { BotsCoreService } from "../BotsCoreService.ts";

export interface OfficialChannelWebhookResult {
  readonly status: 200 | 202 | 400 | 401 | 403 | 409 | 413 | 429 | 503;
  readonly body: Readonly<Record<string, unknown>> | string;
  readonly contentType?: "application/json" | "text/plain; charset=utf-8" | undefined;
  readonly headers: Readonly<Record<string, string>>;
}

export const OFFICIAL_WEBHOOK_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export interface OfficialChannelBaseDeps {
  readonly kernel: PluginKernel.PluginKernelService;
  readonly botsCore: BotsCoreService;
  readonly secretStore?: ServerSecretStore["Service"] | undefined;
  readonly getThreadBridge: () => BotsThreadBridge | undefined;
  readonly hasControlPlaneApproval: (requestId: string) => Effect.Effect<boolean>;
  readonly bindAllowlist?: BotChannelAllowlistBindFn | undefined;
  readonly applyImportedConfig?:
    | ((input: {
        readonly pluginId: string;
        readonly patch: Readonly<Record<string, unknown>>;
      }) => Effect.Effect<void, BotChannelError>)
    | undefined;
  readonly emitEvent: (
    kind: string,
    payload: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void>;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly webSocketFactory?: BotChannelWebSocketFactory | undefined;
  readonly autoStartChannels?: boolean | undefined;
  readonly getWorkspaceRoots?: (() => Effect.Effect<ReadonlyArray<string>>) | undefined;
}

export const defaultWebSocketFactory: BotChannelWebSocketFactory = (url) => {
  const ws = new globalThis.WebSocket(url);
  return ws as unknown as BotChannelWebSocketLike;
};

/** Constructs a WebSocket safely without throwing synchronous defects into Effect fibers. */
export function safeCreateWebSocket(
  wsFactory: BotChannelWebSocketFactory,
  url: string,
): BotChannelWebSocketLike | null {
  try {
    return wsFactory(url);
  } catch {
    return null;
  }
}

/** Sends a WebSocket frame only when OPEN and swallows transient synchronous socket errors. */
export function safeWebSocketSend(ws: BotChannelWebSocketLike, data: string | Uint8Array): boolean {
  if (ws.readyState !== 1) return false;
  try {
    ws.send(data);
    return true;
  } catch {
    return false;
  }
}

/** Closes a WebSocket safely without throwing synchronous errors into Effect fibers. */
export function safeWebSocketClose(
  ws: BotChannelWebSocketLike,
  code?: number,
  reason?: string,
): void {
  try {
    ws.close(code, reason);
  } catch {
    // Ignore close errors.
  }
}

export interface BoundedReplayTracker {
  readonly checkAndRecord: (key: string, nowMs: number) => boolean;
  readonly reset: () => void;
}

/** Bounded sliding-window replay deduplicator capping memory at maxEntries. */
export function createBoundedReplayTracker(options?: {
  readonly windowMs?: number | undefined;
  readonly maxEntries?: number | undefined;
}): BoundedReplayTracker {
  const windowMs = options?.windowMs ?? 300_000;
  const maxEntries = options?.maxEntries ?? 10_000;
  const seen = new Map<string, number>();

  return {
    checkAndRecord: (key, nowMs) => {
      for (const [k, ts] of seen.entries()) {
        if (nowMs - ts > windowMs) {
          seen.delete(k);
        }
      }
      if (seen.has(key)) {
        return false;
      }
      while (seen.size >= maxEntries) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      seen.set(key, nowMs);
      return true;
    },
    reset: () => {
      seen.clear();
    },
  };
}

export interface SecretSlot {
  readonly getSecretRef: () => string;
  readonly setSecretRef: (nextRef: string) => Effect.Effect<string | undefined>;
  readonly hydrate: () => Effect.Effect<string | undefined>;
  readonly getCached: () => string | undefined;
  readonly setSecret: (
    rawValue: string,
    validator?: (trimmed: string) => string | undefined,
  ) => Effect.Effect<{ readonly configured: true; readonly secretRef: string }, BotChannelError>;
  readonly clearSecret: () => Effect.Effect<
    { readonly configured: false; readonly secretRef: string },
    BotChannelError
  >;
}

/** Manages one ServerSecretStore-backed secret ref within a plugin's declared namespace. */
export function createSecretSlot(options: {
  readonly pluginId: string;
  readonly namespace: string;
  readonly initialRef: string;
  readonly secretStore?: ServerSecretStore["Service"] | undefined;
}): SecretSlot {
  let secretRef = options.initialRef;
  let cached: string | undefined;

  const assertAllowed = (ref: string) =>
    assertPluginSecretRefAllowed({
      pluginId: options.pluginId,
      declaredNamespaces: [options.namespace],
      secretRef: ref,
    }).pipe(
      Effect.mapError(
        (err) =>
          new BotChannelError({
            message: `${options.pluginId} secretRef "${err.secretRef}" denied (${err.reason}). Allowed namespace: ${options.namespace}.`,
          }),
      ),
    );

  const hydrate = Effect.fn("OfficialChannelCommon.hydrateSecret")(function* () {
    if (!options.secretStore) {
      return cached;
    }
    const checked = yield* assertAllowed(secretRef).pipe(Effect.option);
    if (Option.isNone(checked)) {
      cached = undefined;
      return undefined;
    }
    const stored = yield* options.secretStore
      .get(secretRef)
      .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    if (Option.isSome(stored)) {
      const decoded = new TextDecoder().decode(stored.value).trim();
      cached = decoded.length > 0 ? decoded : undefined;
    } else {
      cached = undefined;
    }
    return cached;
  });

  const setSecretRef = Effect.fn("OfficialChannelCommon.setSecretRef")(function* (nextRef: string) {
    if (nextRef !== secretRef) {
      secretRef = nextRef;
      cached = undefined;
      return yield* hydrate();
    }
    return cached;
  });

  const setSecret: SecretSlot["setSecret"] = Effect.fn("OfficialChannelCommon.setSecret")(
    function* (rawValue, validator) {
      const value = rawValue.trim();
      if (value.length === 0 || value.length > 2048) {
        return yield* new BotChannelError({
          message: `Secret value for ${secretRef} must be 1 to 2048 characters.`,
        });
      }
      if (validator) {
        const errMsg = validator(value);
        if (errMsg) {
          return yield* new BotChannelError({ message: errMsg });
        }
      }
      yield* assertAllowed(secretRef);
      if (!options.secretStore) {
        return yield* new BotChannelError({
          message: "ServerSecretStore is unavailable on this CoByte host.",
        });
      }
      yield* options.secretStore.set(secretRef, new TextEncoder().encode(value)).pipe(
        Effect.mapError(
          (err) =>
            new BotChannelError({
              message: `Failed persisting secret ${secretRef}: ${err.message}`,
            }),
        ),
      );
      cached = value;
      return { configured: true as const, secretRef };
    },
  );

  const clearSecret: SecretSlot["clearSecret"] = Effect.fn("OfficialChannelCommon.clearSecret")(
    function* () {
      yield* assertAllowed(secretRef);
      if (options.secretStore) {
        yield* options.secretStore.remove(secretRef).pipe(
          Effect.mapError(
            (err) =>
              new BotChannelError({
                message: `Failed clearing secret ${secretRef}: ${err.message}`,
              }),
          ),
        );
      }
      cached = undefined;
      return { configured: false as const, secretRef };
    },
  );

  return {
    getSecretRef: () => secretRef,
    setSecretRef,
    hydrate,
    getCached: () => cached,
    setSecret,
    clearSecret,
  };
}
