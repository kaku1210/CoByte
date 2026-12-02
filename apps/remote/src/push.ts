import {
  parseRemoteDeepLink,
  validatePushSubscription,
  type PushPermissionState,
  type RemoteDeepLinkTarget,
  type WebPushSubscriptionPayload,
} from "@cobyte/surface-bridge";
import { fromBase64url } from "@cobyte/surface-bridge/remote";

export function getNotificationPermission(): PushPermissionState {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

export async function subscribeBrowserPush(vapidPublicKey: string | null): Promise<{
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
  const registration = await navigator.serviceWorker.ready;
  let existing = await registration.pushManager.getSubscription();
  if (!existing) {
    if (!vapidPublicKey) {
      return {
        permission,
        subscription: null,
        note: "Notifications permitted. Configure a host VAPID key to register background push.",
      };
    }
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
  return { permission, subscription: validated };
}

export async function unsubscribeBrowserPush(): Promise<string | undefined> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return undefined;
  const registration = await navigator.serviceWorker.getRegistration();
  const existing = await registration?.pushManager?.getSubscription();
  if (!existing) return undefined;
  const endpoint = existing.endpoint;
  await existing.unsubscribe();
  return endpoint;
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
