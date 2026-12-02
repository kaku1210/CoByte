import type { RemoteSession, SignedModule } from "@cobyte/surface-bridge/remote";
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

interface StoredHostRecord {
  meta: HostSummary;
  device: Omit<Connection, "routeToken">;
  key: CryptoKey;
}

type Row = { name: string; bytes: Uint8Array; iv: Uint8Array };
type Meta = { name: string; size: number; stamp: number };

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

function hostRecordKey(hostId: string) {
  return "host:" + hostId;
}

function scopedKey(name: string, hostId = activeHostId) {
  return hostId ? `${hostId}::${name}` : name;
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

export async function saveConnection(conn: Connection) {
  if (conn.tier === 0) return;
  const database = await openVault();
  // Every host receives its own non-extractable AES-256-GCM vault key to prevent cross-host cache decryption.
  const hostKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  activeKey = hostKey;
  activeHostId = conn.hostId;
  budget = conn.tier === 1 ? 50 * 1024 * 1024 : 200 * 1024 * 1024;
  const tx = database.transaction("device", "readwrite");
  const { routeToken, ...device } = conn;
  const record: StoredHostRecord = {
    meta: toHostSummary(conn),
    device,
    key: hostKey,
  };
  const store = tx.objectStore("device");
  store.put(record, hostRecordKey(conn.hostId));
  store.put(conn.hostId, "activeHostId");
  await done(tx);
  await cacheValue("route", routeToken);
}

export async function restoreConnection(requestedHostId?: string): Promise<Connection> {
  if (!(await hasDatabase())) throw new Error("No saved device on this browser.");
  const database = await openVault();
  const store = database.transaction("device").objectStore("device");
  const savedActive = (await request(store.get("activeHostId"))) as string | undefined;
  const records = await readAllHostRecords(database);
  const targetId = requestedHostId ?? savedActive ?? records[0]?.meta.hostId;
  let record = targetId ? records.find((r) => r.meta.hostId === targetId) : undefined;

  if (!record) {
    // Support seamless upgrade from single-host v1 "connection" entry if present.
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
    activeKey = legacy.key;
    activeHostId = "";
    budget = legacy.device.tier === 1 ? 50 * 1024 * 1024 : 200 * 1024 * 1024;
    const legacyRoute = await cached<string>("route");
    if (legacyRoute === undefined)
      throw new Error("Saved connection is incomplete. Pair this device again.");
    const migrated: Connection = {
      hostId: legacy.device.session.deviceId,
      label: "CoByte Host",
      endpointOrigin: "",
      addedAt: Date.now(),
      session: legacy.device.session,
      tier: legacy.device.tier,
      routeToken: legacyRoute,
    };
    await saveConnection(migrated);
    return migrated;
  }

  activeKey = record.key;
  activeHostId = record.meta.hostId;
  budget = record.device.tier === 1 ? 50 * 1024 * 1024 : 200 * 1024 * 1024;
  if (savedActive !== activeHostId) {
    const tx = database.transaction("device", "readwrite");
    tx.objectStore("device").put(activeHostId, "activeHostId");
    await done(tx);
  }
  const routeToken = await cached<string>("route");
  if (routeToken === undefined)
    throw new Error("Saved connection is incomplete. Pair this device again.");
  return { ...record.device, routeToken };
}

export async function removeHostConnection(hostId: string): Promise<number> {
  await purgeHostModuleCaches(hostId);
  if (!(await hasDatabase())) return 0;
  const database = await openVault();
  const prefix = hostId + "::";
  const tx = database.transaction(["device", "cache", "metadata"], "readwrite");
  const deviceStore = tx.objectStore("device");
  const cacheStore = tx.objectStore("cache");
  const metaStore = tx.objectStore("metadata");
  deviceStore.delete(hostRecordKey(hostId));

  const cursor = cacheStore.openCursor();
  cursor.onsuccess = () => {
    const c = cursor.result;
    if (!c) return;
    if (typeof c.key === "string" && c.key.startsWith(prefix)) {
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

export async function cached<T>(name: string): Promise<T | undefined> {
  if (!db || !activeKey) return;
  const fullName = scopedKey(name);
  const row = (await request(db.transaction("cache").objectStore("cache").get(fullName))) as
    | Row
    | undefined;
  if (!row) return;
  const bytes = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(row.iv),
      additionalData: new TextEncoder().encode(fullName),
    },
    activeKey,
    new Uint8Array(row.bytes),
  );
  if (db) {
    const tx = db.transaction("metadata", "readwrite");
    tx.objectStore("metadata").put({
      name: fullName,
      size: row.bytes.byteLength,
      stamp: Date.now(),
    });
    await done(tx);
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

export async function discard(name: string) {
  if (!db) return;
  const fullName = scopedKey(name);
  const tx = db.transaction(["cache", "metadata"], "readwrite");
  tx.objectStore("cache").delete(fullName);
  tx.objectStore("metadata").delete(fullName);
  await done(tx);
}

export async function cacheValue(name: string, value: unknown) {
  if (!db || !activeKey) return;
  const fullName = scopedKey(name);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(fullName) },
      activeKey,
      new TextEncoder().encode(JSON.stringify(value)),
    ),
  );
  const database = db;
  if (!database) return;
  const tx = database.transaction(["cache", "metadata"], "readwrite");
  const store = tx.objectStore("cache");
  const metadata = tx.objectStore("metadata");
  store.put({ name: fullName, bytes, iv });
  metadata.put({ name: fullName, size: bytes.byteLength, stamp: Date.now() });
  // Scan metadata by recency, discarding the oldest encrypted snapshots. Route tokens and unsent commands are never evicted.
  let used = 0;
  const cursor = metadata.index("stamp").openCursor(null, "prev");
  cursor.onsuccess = () => {
    const c = cursor.result;
    if (!c) return;
    const row = c.value as Meta;
    used += row.size;
    const protectedRow =
      row.name === "outbox" ||
      row.name === "route" ||
      row.name.endsWith("::outbox") ||
      row.name.endsWith("::route");
    if (used > budget && !protectedRow) {
      store.delete(row.name);
      c.delete();
    }
    c.continue();
  };
  await done(tx);
}
