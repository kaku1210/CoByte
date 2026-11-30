import type { RemoteSession } from "@cobyte/surface-bridge/remote";
import type { Tier } from "./model";

const databaseName = "cobyte-remote";
export interface Connection {
  session: RemoteSession;
  routeToken: string;
  tier: Tier;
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
let key: CryptoKey | undefined;
let budget = 0;
export async function eraseVault() {
  key = undefined;
  db?.close();
  db = undefined;
  await new Promise<void>((resolve, reject) => {
    const deletion = indexedDB.deleteDatabase(databaseName);
    deletion.onsuccess = () => resolve();
    deletion.onerror = () => reject(deletion.error);
    deletion.onblocked = () => reject(new Error("Close other CoByte Remote tabs and try again."));
  });
}
async function openVault() {
  const opening = indexedDB.open(databaseName, 1);
  opening.onupgradeneeded = () => {
    const database = opening.result;
    database.createObjectStore("device");
    database.createObjectStore("cache", { keyPath: "name" });
    database.createObjectStore("metadata", { keyPath: "name" }).createIndex("stamp", "stamp");
  };
  db = await request(opening);
  db.onversionchange = () => {
    db?.close();
    db = undefined;
    key = undefined;
  };
  return db;
}
export async function saveConnection(conn: Connection) {
  if (conn.tier === 0) return;
  const database = await openVault();
  key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  budget = conn.tier === 1 ? 50 * 1024 * 1024 : 200 * 1024 * 1024;
  const tx = database.transaction("device", "readwrite");
  const { routeToken, ...device } = conn;
  tx.objectStore("device").put({ device, key }, "connection");
  await done(tx);
  await cacheValue("route", routeToken);
}
export async function restoreConnection(): Promise<Connection> {
  if (
    indexedDB.databases &&
    !(await indexedDB.databases()).some((item) => item.name === databaseName)
  )
    throw new Error("No saved device on this browser.");
  const database = await openVault();
  const value = (await request(
    database.transaction("device").objectStore("device").get("connection"),
  )) as { device: Omit<Connection, "routeToken">; key: CryptoKey } | undefined;
  if (!value) {
    await eraseVault();
    throw new Error("No saved device on this browser.");
  }
  key = value.key;
  budget = value.device.tier === 1 ? 50 * 1024 * 1024 : 200 * 1024 * 1024;
  const routeToken = await cached<string>("route");
  if (routeToken === undefined)
    throw new Error("Saved connection is incomplete. Pair this device again.");
  return { ...value.device, routeToken };
}
export async function cached<T>(name: string): Promise<T | undefined> {
  if (!db || !key) return;
  const row = (await request(db.transaction("cache").objectStore("cache").get(name))) as
    | Row
    | undefined;
  if (!row) return;
  const bytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(row.iv), additionalData: new TextEncoder().encode(name) },
    key,
    new Uint8Array(row.bytes),
  );
  if (db) {
    const tx = db.transaction("metadata", "readwrite");
    tx.objectStore("metadata").put({ name, size: row.bytes.byteLength, stamp: Date.now() });
    await done(tx);
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}
export async function discard(name: string) {
  if (!db) return;
  const tx = db.transaction(["cache", "metadata"], "readwrite");
  tx.objectStore("cache").delete(name);
  tx.objectStore("metadata").delete(name);
  await done(tx);
}
export async function cacheValue(name: string, value: unknown) {
  if (!db || !key) return;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) },
      key,
      new TextEncoder().encode(JSON.stringify(value)),
    ),
  );
  const database = db;
  if (!database) return;
  const tx = database.transaction(["cache", "metadata"], "readwrite");
  const store = tx.objectStore("cache");
  const metadata = tx.objectStore("metadata");
  store.put({ name, bytes, iv });
  metadata.put({ name, size: bytes.byteLength, stamp: Date.now() });
  // Scan metadata by recency, discarding the oldest encrypted snapshots. An unsent command is never evicted.
  let used = 0;
  const cursor = metadata.index("stamp").openCursor(null, "prev");
  cursor.onsuccess = () => {
    const c = cursor.result;
    if (!c) return;
    const row = c.value as Meta;
    used += row.size;
    if (used > budget && row.name !== "outbox" && row.name !== "route") {
      store.delete(row.name);
      c.delete();
    }
    c.continue();
  };
  await done(tx);
}
