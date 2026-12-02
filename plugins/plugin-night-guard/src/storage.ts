// @effect-diagnostics nodeBuiltinImport:off -- Isolated plugin KV storage manages a dedicated SQLite file under the plugin data directory.
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { openPluginKvPool, PLUGIN_KV_MAX_VALUE_BYTES } from "@cobyte/plugin-kernel/storage";
import type { PluginKvStore } from "@cobyte/plugin-sdk/server";

import { NIGHT_GUARD_PLUGIN_ID } from "./config.ts";
import {
  EMPTY_NIGHT_GUARD_STATE,
  type EmittedWindowRecord,
  type MorningDigest,
  type NightGuardPersistedState,
  type QueuedNightGuardEvent,
} from "./types.ts";

const KV_NAMESPACE = "night-guard";
const KV_META_KEY = "meta";
const KV_QUEUE_KEY = "queue";
const KV_HISTORY_KEY = "history";

export class NightGuardStorageError extends Schema.TaggedError<NightGuardStorageError>()(
  "NightGuardStorageError",
  {
    message: Schema.String,
  },
) {}

export interface NightGuardStateStore {
  readonly load: () => Effect.Effect<NightGuardPersistedState>;
  readonly save: (state: NightGuardPersistedState) => Effect.Effect<void, NightGuardStorageError>;
  readonly purge: () => Effect.Effect<void>;
  readonly close: () => Effect.Effect<void>;
}

interface PersistedMetaPayload {
  readonly schemaVersion: 1;
  readonly emittedWindows: Readonly<Record<string, EmittedWindowRecord>>;
  readonly manualOverride?: NightGuardPersistedState["manualOverride"];
}

function parseJsonSafe<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function serializeMetaPayload(meta: PersistedMetaPayload): string {
  return JSON.stringify(meta);
}

/** Keeps serialized JSON arrays strictly under the 64 KiB PluginKvPool per-value limit. */
function serializeArrayWithinKvLimit<T>(items: ReadonlyArray<T>): string {
  const full = JSON.stringify(items);
  if (Buffer.byteLength(full, "utf8") <= PLUGIN_KV_MAX_VALUE_BYTES) {
    return full;
  }
  const trimmed = [...items];
  while (trimmed.length > 0) {
    trimmed.shift();
    const candidate = JSON.stringify(trimmed);
    if (Buffer.byteLength(candidate, "utf8") <= PLUGIN_KV_MAX_VALUE_BYTES) {
      return candidate;
    }
  }
  return "[]";
}

/**
 * Persists Night Guard state via the host PluginKvStore (Tier-2 bounded plugin_kv).
 * Splits metadata, active queue, and digest history across independent KV keys to respect the 64 KiB cap.
 */
export function createKvBackedNightGuardStore(
  kv: PluginKvStore,
  options?: {
    readonly onPurge?: (() => void) | undefined;
    readonly onClose?: (() => void) | undefined;
  },
): NightGuardStateStore {
  const load = Effect.fn("nightGuardStore.kv.load")(function* () {
    const metaRaw = yield* kv.get(KV_NAMESPACE, KV_META_KEY);
    const queueRaw = yield* kv.get(KV_NAMESPACE, KV_QUEUE_KEY);
    const historyRaw = yield* kv.get(KV_NAMESPACE, KV_HISTORY_KEY);

    const meta = parseJsonSafe<PersistedMetaPayload>(metaRaw, {
      schemaVersion: 1,
      emittedWindows: {},
    });
    const queuedEvents = parseJsonSafe<ReadonlyArray<QueuedNightGuardEvent>>(queueRaw, []);
    const digestHistory = parseJsonSafe<ReadonlyArray<MorningDigest>>(historyRaw, []);

    return {
      schemaVersion: 1,
      queuedEvents: Array.isArray(queuedEvents) ? queuedEvents : [],
      emittedWindows:
        meta.emittedWindows && typeof meta.emittedWindows === "object" ? meta.emittedWindows : {},
      digestHistory: Array.isArray(digestHistory) ? digestHistory : [],
      ...(meta.manualOverride !== undefined ? { manualOverride: meta.manualOverride } : {}),
    } satisfies NightGuardPersistedState;
  });

  const save = Effect.fn("nightGuardStore.kv.save")(function* (state: NightGuardPersistedState) {
    const metaPayload: PersistedMetaPayload = {
      schemaVersion: 1,
      emittedWindows: state.emittedWindows,
      ...(state.manualOverride !== undefined ? { manualOverride: state.manualOverride } : {}),
    };
    const mapKvError = (err: Error) => new NightGuardStorageError({ message: err.message });
    yield* kv
      .set(KV_NAMESPACE, KV_META_KEY, serializeMetaPayload(metaPayload))
      .pipe(Effect.mapError(mapKvError));
    yield* kv
      .set(KV_NAMESPACE, KV_QUEUE_KEY, serializeArrayWithinKvLimit(state.queuedEvents))
      .pipe(Effect.mapError(mapKvError));
    yield* kv
      .set(KV_NAMESPACE, KV_HISTORY_KEY, serializeArrayWithinKvLimit(state.digestHistory))
      .pipe(Effect.mapError(mapKvError));
  });

  const purge = Effect.fn("nightGuardStore.kv.purge")(function* () {
    yield* kv.delete(KV_NAMESPACE, KV_META_KEY);
    yield* kv.delete(KV_NAMESPACE, KV_QUEUE_KEY);
    yield* kv.delete(KV_NAMESPACE, KV_HISTORY_KEY);
    options?.onPurge?.();
  });

  const close = () =>
    Effect.sync(() => {
      options?.onClose?.();
    });

  return { load, save, purge, close };
}

/**
 * Opens an isolated SQLite-backed KV store inside `<pluginsDataDir>/official.night-guard/night-guard-kv.sqlite`.
 * Never touches ~/.cobyte/userdata/statev2.sqlite or legacy directories.
 */
export function createIsolatedDirNightGuardStore(
  pluginsDataDir: string,
  pluginId: string = NIGHT_GUARD_PLUGIN_ID,
): NightGuardStateStore & { readonly dbPath: string } {
  const safeId = pluginId.replace(/[^a-zA-Z0-9._-]/gu, "_");
  const dbPath = NodePath.join(pluginsDataDir, safeId, "night-guard-kv.sqlite");
  const pool = openPluginKvPool(dbPath);
  let closed = false;

  const kvAdapter: PluginKvStore = {
    get: (ns, key) => Effect.sync(() => (closed ? undefined : pool.get(pluginId, ns, key))),
    set: (ns, key, jsonValue, expiresAt) =>
      closed
        ? Effect.fail(
            new NightGuardStorageError({
              message: "Night Guard storage handle is already closed.",
            }),
          )
        : pool
            .set(pluginId, ns, key, jsonValue, expiresAt ?? null)
            .pipe(Effect.mapError((err) => new NightGuardStorageError({ message: err.message }))),
    delete: (ns, key) =>
      Effect.sync(() => {
        if (!closed) {
          pool.delete(pluginId, ns, key);
        }
      }),
  };

  const base = createKvBackedNightGuardStore(kvAdapter, {
    onPurge: () => {
      if (!closed) {
        pool.purgePlugin(pluginId);
      }
    },
    onClose: () => {
      if (!closed) {
        closed = true;
        pool.close();
      }
    },
  });

  return { ...base, dbPath };
}

/** Deterministic in-memory store for lightweight unit tests. */
export function createInMemoryNightGuardStore(
  initialState: NightGuardPersistedState = EMPTY_NIGHT_GUARD_STATE,
): NightGuardStateStore {
  let state: NightGuardPersistedState = structuredClone(initialState);

  const load = () => Effect.sync(() => structuredClone(state));

  const save = (next: NightGuardPersistedState) =>
    Effect.sync(() => {
      state = structuredClone(next);
    });

  const purge = () =>
    Effect.sync(() => {
      state = structuredClone(EMPTY_NIGHT_GUARD_STATE);
    });

  const close = () => Effect.void;

  return { load, save, purge, close };
}
