import { base64url, type RemoteSession, type SignedModule } from "@cobyte/surface-bridge/remote";
import type { HostSummary, Tier } from "./model";

const databaseName = "cobyte-remote";
const moduleCachePrefix = "cobyte-remote-modules-";

export interface Connection {
  hostId: string;
  label: string;
  endpointOrigin: string;
  environmentId?: string;
  addedAt: number;
  session: RemoteSession;
  routeToken: string;
  tier: Tier;
}

export interface VaultScope {
  readonly hostId: string;
  readonly key: CryptoKey;
  readonly budget: number;
}

interface StoredHostRecord {
  meta: HostSummary;
  device: Omit<Connection, "routeToken">;
  key: CryptoKey;
}

type Row = { name: string; hostId?: string; bytes: Uint8Array; iv: Uint8Array };
type Meta = { name: string; hostId?: string; size: number; stamp: number };

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Storage write failed"));
  });
}

let db: IDBDatabase | undefined;
let activeKey: CryptoKey | undefined;
let activeHostId = "";
let budget = 0;

function budgetForTier(tier: Tier): number {
  return tier === 1 ? 50 * 1024 * 1024 : 200 * 1024 * 1024;
}

function hostRecordKey(hostId: string) {
  return "host:" + hostId;
}

function scopedKey(name: string, hostId = activeHostId) {
  return hostId ? `${encodeURIComponent(hostId)}\0${name}` : name;
}

function legacyScopedKey(name: string, hostId = activeHostId) {
  return hostId ? `${hostId}::${name}` : name;
}

function rowBelongsToHost(row: { name: string; hostId?: string }, hostId: string): boolean {
  if (typeof row.hostId === "string") return row.hostId === hostId;
  return row.name.startsWith(`${encodeURIComponent(hostId)}\0`);
}

export function activeVaultScope(): VaultScope | undefined {
  if (!activeKey || !activeHostId) return undefined;
  return { hostId: activeHostId, key: activeKey, budget };
}

export async function deriveSigningKeyHostId(signingKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signingKey));
  return "key:" + base64url(digest).slice(0, 22);
}

async function encryptRow(
  fullName: string,
  hostId: string,
  key: CryptoKey,
  value: unknown,
): Promise<{ row: Row; meta: Meta }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(fullName) },
      key,
      new TextEncoder().encode(JSON.stringify(value)),
    ),
  );
  return {
    row: { name: fullName, hostId, bytes, iv },
    meta: { name: fullName, hostId, size: bytes.byteLength, stamp: Date.now() },
  };
}

async function decryptRow<T>(row: Row, key: CryptoKey): Promise<T> {
  const bytes = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(row.iv),
      additionalData: new TextEncoder().encode(row.name),
    },
    key,
    new Uint8Array(row.bytes),
  );
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function moduleCacheName(hostId: string) {
  return moduleCachePrefix + encodeURIComponent(hostId);
}

function moduleCacheUrl(moduleId: string) {
  return new URL("./__cobyte_module__/" + encodeURIComponent(moduleId), self.location.href).href;
}

export function toHostSummary(conn: Connection): HostSummary {
  return {
    hostId: conn.hostId,
    label: conn.label,
    endpointOrigin: conn.endpointOrigin,
    deviceId: conn.session.deviceId,
    tier: conn.tier,
    ...(conn.environmentId ? { environmentId: conn.environmentId } : {}),
    addedAt: conn.addedAt,
  };
}

export async function purgeHostModuleCaches(hostId?: string) {
  if (typeof caches === "undefined") return;
  const target = hostId ? moduleCacheName(hostId) : null;
  for (const name of await caches.keys()) {
    if (target ? name === target : name.startsWith(moduleCachePrefix)) {
      await caches.delete(name);
    }
  }
}

export async function readCachedModule(
  hostId: string,
  moduleId: string,
): Promise<SignedModule | undefined> {
  if (!hostId || typeof caches === "undefined") return undefined;
  const names = await caches.keys();
  const bucket = moduleCacheName(hostId);
  if (!names.includes(bucket)) return undefined;
  const cache = await caches.open(bucket);
  const hit = await cache.match(moduleCacheUrl(moduleId));
  if (!hit) return undefined;
  return (await hit.json()) as SignedModule;
}

export async function writeCachedModule(
  hostId: string,
  moduleId: string,
  bundle: SignedModule,
): Promise<void> {
  if (!hostId || typeof caches === "undefined") return;
  const cache = await caches.open(moduleCacheName(hostId));
  await cache.put(
    moduleCacheUrl(moduleId),
    new Response(JSON.stringify(bundle), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    }),
  );
}

export async function purgeCachedModule(hostId: string, moduleId: string): Promise<void> {
  if (!hostId || typeof caches === "undefined") return;
  const bucket = moduleCacheName(hostId);
  const names = await caches.keys();
  if (!names.includes(bucket)) return;
  const cache = await caches.open(bucket);
  await cache.delete(moduleCacheUrl(moduleId));
  const remaining = await cache.keys();
  if (remaining.length === 0) await caches.delete(bucket);
}

export async function listCachedModuleIds(hostId: string): Promise<string[]> {
  if (!hostId || typeof caches === "undefined") return [];
  const bucket = moduleCacheName(hostId);
  const names = await caches.keys();
  if (!names.includes(bucket)) return [];
  const cache = await caches.open(bucket);
  const keys = await cache.keys();
  const ids: string[] = [];
  for (const req of keys) {
    const marker = "/__cobyte_module__/";
    const idx = req.url.indexOf(marker);
    if (idx >= 0) ids.push(decodeURIComponent(req.url.slice(idx + marker.length)));
  }
  return ids;
}

export async function eraseVault() {
  activeKey = undefined;
  activeHostId = "";
  db?.close();
  db = undefined;
  await purgeHostModuleCaches();
  await new Promise<void>((resolve, reject) => {
    const deletion = indexedDB.deleteDatabase(databaseName);
    deletion.onsuccess = () => resolve();
    deletion.onerror = () => reject(deletion.error);
    deletion.onblocked = () => reject(new Error("Close other CoByte Remote tabs and try again."));
  });
}

async function hasDatabase(): Promise<boolean> {
  if (!indexedDB.databases) return true;
  return (await indexedDB.databases()).some((item) => item.name === databaseName);
}

async function openVault() {
  if (db) return db;
  const opening = indexedDB.open(databaseName, 1);
  opening.onupgradeneeded = () => {
    const database = opening.result;
    if (!database.objectStoreNames.contains("device")) database.createObjectStore("device");
    if (!database.objectStoreNames.contains("cache"))
      database.createObjectStore("cache", { keyPath: "name" });
    if (!database.objectStoreNames.contains("metadata"))
      database.createObjectStore("metadata", { keyPath: "name" }).createIndex("stamp", "stamp");
  };
  db = await request(opening);
  db.onversionchange = () => {
    db?.close();
    db = undefined;
    activeKey = undefined;
    activeHostId = "";
  };
  return db;
}

async function readAllHostRecords(database: IDBDatabase): Promise<StoredHostRecord[]> {
  const tx = database.transaction("device", "readonly");
  const store = tx.objectStore("device");
  const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
  const records: StoredHostRecord[] = [];
  for (let i = 0; i < keys.length; i++) {
    const id = keys[i];
    const value = values[i] as StoredHostRecord | undefined;
    if (typeof id === "string" && id.startsWith("host:") && value?.meta && value.key) {
      records.push(value);
    }
  }
  records.sort((a, b) => b.meta.addedAt - a.meta.addedAt);
  return records;
}

export async function listSavedHosts(): Promise<{
  items: HostSummary[];
  activeHostId: string | null;
}> {
  if (!(await hasDatabase())) return { items: [], activeHostId: null };
  const database = await openVault();
  const records = await readAllHostRecords(database);
  const current = (await request(
    database.transaction("device").objectStore("device").get("activeHostId"),
  )) as string | undefined;
  return {
    items: records.map((r) => r.meta),
    activeHostId: current ?? records[0]?.meta.hostId ?? null,
  };
}

export async function findSavedHostSigningKey(hostId: string): Promise<string | undefined> {
  if (!hostId || !(await hasDatabase())) return undefined;
  const database = await openVault();
  const existing = (await request(
    database.transaction("device").objectStore("device").get(hostRecordKey(hostId)),
  )) as StoredHostRecord | undefined;
  return existing?.device?.session?.signingKey;
}

export async function saveConnection(conn: Connection) {
  if (conn.tier === 0) return;
  const database = await openVault();
  const existing = (await request(
    database.transaction("device").objectStore("device").get(hostRecordKey(conn.hostId)),
  )) as StoredHostRecord | undefined;

  const sameIdentity =
    existing !== undefined &&
    existing.device?.session?.signingKey === conn.session.signingKey &&
    existing.key !== undefined;

  // Reuse the verified host's vault key when re-pairing the same host identity so cached snapshots
  // and queued outbox commands stay decryptable. On key replacement, migrate any decryptable outbox
  // rows into a fresh key and purge stale ciphertext/modules atomically.
  let hostKey: CryptoKey;
  let migratedOutbox: unknown | undefined;
  const replaceExistingCiphertext = existing !== undefined && !sameIdentity;

  if (sameIdentity) {
    hostKey = existing.key;
  } else {
    if (replaceExistingCiphertext) {
      await purgeHostModuleCaches(conn.hostId);
      const oldScope: VaultScope = {
        hostId: conn.hostId,
        key: existing.key,
        budget: budgetForTier(existing.device.tier),
      };
      try {
        migratedOutbox = await cached("outbox", oldScope);
      } catch {
        migratedOutbox = undefined;
      }
    }
    hostKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
  }

  const routeEntry = await encryptRow(
    scopedKey("route", conn.hostId),
    conn.hostId,
    hostKey,
    conn.routeToken,
  );
  const outboxEntry =
    migratedOutbox !== undefined
      ? await encryptRow(scopedKey("outbox", conn.hostId), conn.hostId, hostKey, migratedOutbox)
      : undefined;

  const { routeToken: _routeToken, ...device } = conn;
  const record: StoredHostRecord = {
    meta: toHostSummary(conn),
    device,
    key: hostKey,
  };

  // Commit the device record, active host pointer, encrypted route, and any migrated outbox atomically.
  const tx = database.transaction(["device", "cache", "metadata"], "readwrite");
  const deviceStore = tx.objectStore("device");
  const cacheStore = tx.objectStore("cache");
  const metaStore = tx.objectStore("metadata");

  if (replaceExistingCiphertext) {
    const legacyPrefix = conn.hostId + "::";
    const cursor = cacheStore.openCursor();
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (!c) return;
      const row = c.value as Row;
      const keyStr = typeof c.key === "string" ? c.key : "";
      if (rowBelongsToHost(row, conn.hostId) || (!row.hostId && keyStr.startsWith(legacyPrefix))) {
        c.delete();
        metaStore.delete(c.key);
      }
      c.continue();
    };
  }

  deviceStore.put(record, hostRecordKey(conn.hostId));
  deviceStore.put(conn.hostId, "activeHostId");
  cacheStore.put(routeEntry.row);
  metaStore.put(routeEntry.meta);
  if (outboxEntry) {
    cacheStore.put(outboxEntry.row);
    metaStore.put(outboxEntry.meta);
  }
  await done(tx);

  activeKey = hostKey;
  activeHostId = conn.hostId;
  budget = budgetForTier(conn.tier);
}

export async function restoreConnection(requestedHostId?: string): Promise<Connection> {
  if (!(await hasDatabase())) throw new Error("No saved device on this browser.");
  const database = await openVault();
  const store = database.transaction("device").objectStore("device");
  const savedActive = (await request(store.get("activeHostId"))) as string | undefined;
  const records = await readAllHostRecords(database);

  if (requestedHostId) {
    const explicit = records.find((r) => r.meta.hostId === requestedHostId);
    if (!explicit) {
      throw new Error("Saved host not found on this browser.");
    }
    return activateHostRecord(database, explicit, savedActive);
  }

  const targetId = savedActive ?? records[0]?.meta.hostId;
  const record = targetId ? records.find((r) => r.meta.hostId === targetId) : undefined;
  if (record) {
    return activateHostRecord(database, record, savedActive);
  }

  // Upgrade single-host v1 "connection" entry ONLY when no v2 host records exist.
  // Migrate route, outbox (preserving command IDs), and cached rows, then delete legacy credentials atomically.
  const legacy = (await request(
    database.transaction("device").objectStore("device").get("connection"),
  )) as
    | {
        device: { session: RemoteSession; tier: Tier };
        key: CryptoKey;
      }
    | undefined;
  if (!legacy) {
    if (!records.length) await eraseVault();
    throw new Error("No saved device on this browser.");
  }

  const migratedHostId = legacy.device.session.signingKey
    ? await deriveSigningKeyHostId(legacy.device.session.signingKey)
    : legacy.device.session.deviceId;
  const allLegacyRows = (await request(
    database.transaction("cache").objectStore("cache").getAll(),
  )) as Row[];
  const legacyRows = allLegacyRows.filter(
    (row) => !row.hostId && !row.name.includes("\0") && !row.name.includes("::"),
  );

  let legacyRoute: string | undefined;
  const migratedEntries: Array<{ row: Row; meta: Meta }> = [];
  for (const oldRow of legacyRows) {
    try {
      const value = await decryptRow<unknown>(oldRow, legacy.key);
      if (oldRow.name === "route" && typeof value === "string") {
        legacyRoute = value;
      }
      migratedEntries.push(
        await encryptRow(scopedKey(oldRow.name, migratedHostId), migratedHostId, legacy.key, value),
      );
    } catch {
      // Drop corrupted legacy entries rather than stranding migration.
    }
  }
  if (legacyRoute === undefined) {
    throw new Error("Saved connection is incomplete. Pair this device again.");
  }

  const migrated: Connection = {
    hostId: migratedHostId,
    label: "CoByte Host",
    endpointOrigin: "",
    addedAt: Date.now(),
    session: legacy.device.session,
    tier: legacy.device.tier,
    routeToken: legacyRoute,
  };
  const { routeToken: _migratedRoute, ...migratedDevice } = migrated;
  const migratedRecord: StoredHostRecord = {
    meta: toHostSummary(migrated),
    device: migratedDevice,
    key: legacy.key,
  };

  const migrateTx = database.transaction(["device", "cache", "metadata"], "readwrite");
  const deviceStore = migrateTx.objectStore("device");
  const cacheStore = migrateTx.objectStore("cache");
  const metaStore = migrateTx.objectStore("metadata");
  deviceStore.put(migratedRecord, hostRecordKey(migratedHostId));
  deviceStore.put(migratedHostId, "activeHostId");
  deviceStore.delete("connection");
  for (const oldRow of legacyRows) {
    cacheStore.delete(oldRow.name);
    metaStore.delete(oldRow.name);
  }
  for (const entry of migratedEntries) {
    cacheStore.put(entry.row);
    metaStore.put(entry.meta);
  }
  await done(migrateTx);

  activeKey = legacy.key;
  activeHostId = migratedHostId;
  budget = budgetForTier(migrated.tier);
  return migrated;
}

async function activateHostRecord(
  database: IDBDatabase,
  record: StoredHostRecord,
  savedActive: string | undefined,
): Promise<Connection> {
  const scope: VaultScope = {
    hostId: record.meta.hostId,
    key: record.key,
    budget: budgetForTier(record.device.tier),
  };
  const routeToken = await cached<string>("route", scope);
  if (routeToken === undefined) {
    throw new Error("Saved connection is incomplete. Pair this device again.");
  }
  activeKey = record.key;
  activeHostId = record.meta.hostId;
  budget = scope.budget;
  if (savedActive !== activeHostId) {
    const tx = database.transaction("device", "readwrite");
    tx.objectStore("device").put(activeHostId, "activeHostId");
    await done(tx);
  }
  return { ...record.device, routeToken };
}

export async function removeHostConnection(hostId: string): Promise<number> {
  await purgeHostModuleCaches(hostId);
  if (!(await hasDatabase())) return 0;
  const database = await openVault();
  const tx = database.transaction(["device", "cache", "metadata"], "readwrite");
  const deviceStore = tx.objectStore("device");
  const cacheStore = tx.objectStore("cache");
  const metaStore = tx.objectStore("metadata");
  deviceStore.delete(hostRecordKey(hostId));

  const cursor = cacheStore.openCursor();
  cursor.onsuccess = () => {
    const c = cursor.result;
    if (!c) return;
    const row = c.value as Row;
    if (rowBelongsToHost(row, hostId)) {
      c.delete();
      metaStore.delete(c.key);
    }
    c.continue();
  };
  await done(tx);

  const remaining = await readAllHostRecords(database);
  if (!remaining.length) {
    await eraseVault();
    return 0;
  }
  if (activeHostId === hostId) {
    activeKey = undefined;
    activeHostId = "";
    const updateTx = database.transaction("device", "readwrite");
    updateTx.objectStore("device").put(remaining[0]!.meta.hostId, "activeHostId");
    await done(updateTx);
  }
  return remaining.length;
}

export async function cached<T>(name: string, scope?: VaultScope): Promise<T | undefined> {
  const effective = scope ?? activeVaultScope();
  if (!db || !effective) return;
  const fullName = scopedKey(name, effective.hostId);
  let row = (await request(db.transaction("cache").objectStore("cache").get(fullName))) as
    | Row
    | undefined;
  if (!row) {
    const legacyName = legacyScopedKey(name, effective.hostId);
    const legacyCandidate = (await request(
      db.transaction("cache").objectStore("cache").get(legacyName),
    )) as Row | undefined;
    if (
      legacyCandidate &&
      (legacyCandidate.hostId === undefined || legacyCandidate.hostId === effective.hostId)
    ) {
      row = legacyCandidate;
    }
  }
  if (!row) return;
  const value = await decryptRow<T>(row, effective.key);
  if (db) {
    const tx = db.transaction("metadata", "readwrite");
    tx.objectStore("metadata").put({
      name: row.name,
      hostId: effective.hostId,
      size: row.bytes.byteLength,
      stamp: Date.now(),
    });
    await done(tx);
  }
  return value;
}

export async function discard(name: string, scope?: VaultScope) {
  const effective = scope ?? activeVaultScope();
  if (!db || !effective) return;
  const fullName = scopedKey(name, effective.hostId);
  const tx = db.transaction(["cache", "metadata"], "readwrite");
  tx.objectStore("cache").delete(fullName);
  tx.objectStore("metadata").delete(fullName);
  await done(tx);
}

export async function cacheValue(name: string, value: unknown, scope?: VaultScope) {
  const effective = scope ?? activeVaultScope();
  if (!db || !effective) return;
  const fullName = scopedKey(name, effective.hostId);
  const { row, meta } = await encryptRow(fullName, effective.hostId, effective.key, value);
  const database = db;
  if (!database) return;
  const tx = database.transaction(["cache", "metadata"], "readwrite");
  const store = tx.objectStore("cache");
  const metadata = tx.objectStore("metadata");
  store.put(row);
  metadata.put(meta);
  const protectedRoute = scopedKey("route", effective.hostId);
  const protectedOutbox = scopedKey("outbox", effective.hostId);
  // Constrain budget accounting and eviction strictly to the target host's own rows.
  let used = 0;
  const cursor = metadata.index("stamp").openCursor(null, "prev");
  cursor.onsuccess = () => {
    const c = cursor.result;
    if (!c) return;
    const entry = c.value as Meta;
    if (!rowBelongsToHost(entry, effective.hostId)) {
      c.continue();
      return;
    }
    used += entry.size;
    const protectedRow = entry.name === protectedOutbox || entry.name === protectedRoute;
    if (used > effective.budget && !protectedRow) {
      store.delete(entry.name);
      c.delete();
    }
    c.continue();
  };
  await done(tx);
}
