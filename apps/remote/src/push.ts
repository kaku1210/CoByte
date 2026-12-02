import {
  parseRemoteDeepLink,
  validatePushSubscription,
  type PushPermissionState,
  type RemoteDeepLinkTarget,
  type WebPushSubscriptionPayload,
} from "@cobyte/surface-bridge";
import { fromBase64url } from "@cobyte/surface-bridge/remote";

const pushOwnersByHost = new Map<string, { endpoint: string; vapidKey: string }>();

function sameVapidKey(
  existingKey: ArrayBuffer | null | undefined,
  vapidPublicKey: string,
): boolean {
  if (!existingKey) return false;
  const expected = fromBase64url(vapidPublicKey);
  const actual = new Uint8Array(existingKey);
  if (actual.byteLength !== expected.byteLength) return false;
  for (let i = 0; i < actual.byteLength; i++) {
    if (actual[i] !== expected[i]) return false;
  }
  return true;
}

export function getNotificationPermission(): PushPermissionState {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

export async function subscribeBrowserPush(
  hostId: string,
  vapidPublicKey: string | null,
): Promise<{
  permission: PushPermissionState;
  subscription: WebPushSubscriptionPayload | null;
  note?: string;
}> {
  if (typeof Notification === "undefined") {
    return {
      permission: "unsupported",
      subscription: null,
      note: "This browser does not expose Web Notifications.",
    };
  }
  const permission =
    Notification.permission === "default"
      ? await Notification.requestPermission()
      : Notification.permission;
  if (permission !== "granted") {
    return {
      permission,
      subscription: null,
      note: "Notification permission was not granted.",
    };
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    return {
      permission,
      subscription: null,
      note: "Browser notifications allowed. Background Web Push requires a PWA service worker.",
    };
  }
  if (!vapidPublicKey) {
    return {
      permission,
      subscription: null,
      note: "Host has not configured a Web Push VAPID key.",
    };
  }
  const registration = await navigator.serviceWorker.ready;
  let existing = await registration.pushManager.getSubscription();
  if (existing && !sameVapidKey(existing.options?.applicationServerKey, vapidPublicKey)) {
    const otherActiveOwner = Array.from(pushOwnersByHost.entries()).some(
      ([ownerHostId, owner]) => ownerHostId !== hostId && owner.endpoint === existing!.endpoint,
    );
    if (otherActiveOwner) {
      return {
        permission,
        subscription: null,
        note: "Another paired host owns this browser push endpoint with a different VAPID key. Disable push on that host first.",
      };
    }
    await existing.unsubscribe();
    existing = null;
  }
  if (!existing) {
    existing = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: fromBase64url(vapidPublicKey),
    });
  }
  const json = existing.toJSON();
  const validated = validatePushSubscription({
    endpoint: json.endpoint,
    expirationTime: json.expirationTime ?? null,
    keys: json.keys,
    privacyMode: "redacted",
  });
  pushOwnersByHost.set(hostId, { endpoint: validated.endpoint, vapidKey: vapidPublicKey });
  return { permission, subscription: validated };
}

export async function unsubscribeBrowserPush(hostId: string): Promise<string | undefined> {
  const owned = pushOwnersByHost.get(hostId);
  pushOwnersByHost.delete(hostId);
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return owned?.endpoint;
  const registration = await navigator.serviceWorker.getRegistration();
  const existing = await registration?.pushManager?.getSubscription();
  if (!existing) return owned?.endpoint;
  const endpoint = existing.endpoint;
  const stillShared = Array.from(pushOwnersByHost.values()).some(
    (entry) => entry.endpoint === endpoint,
  );
  if (!stillShared) {
    await existing.unsubscribe();
  }
  return endpoint;
}

export function forgetHostPushOwnership(hostId: string): void {
  pushOwnersByHost.delete(hostId);
}

export function readInitialDeepLink(): RemoteDeepLinkTarget | null {
  const target = parseRemoteDeepLink(location.search);
  if (target && location.search) {
    history.replaceState(null, "", location.pathname);
  }
  return target;
}

export function listenServiceWorkerDeepLinks(
  onTarget: (target: RemoteDeepLinkTarget) => void,
): () => void {
  if (!("serviceWorker" in navigator)) return () => {};
  const handler = (event: MessageEvent) => {
    const data = event.data as { type?: string; target?: RemoteDeepLinkTarget } | undefined;
    if (data?.type !== "cobyte.deeplink" || !data.target) return;
    onTarget(data.target);
  };
  navigator.serviceWorker.addEventListener("message", handler);
  return () => navigator.serviceWorker.removeEventListener("message", handler);
}
