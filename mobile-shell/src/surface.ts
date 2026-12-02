import type {
  CoByteNotificationsPlugin,
  CoByteSecureKeyPlugin,
  CoByteSurfacePlugin,
} from "./nativePlugins.ts";
import type {
  PushNotificationPayload,
  SurfaceEventName,
  SurfaceEvents,
  WidgetSlotKind,
} from "./types.ts";

export interface NativeSurfacePlugins {
  readonly secureKey: CoByteSecureKeyPlugin;
  readonly notifications: CoByteNotificationsPlugin;
  readonly surface: CoByteSurfacePlugin;
}

const DEVICE_KEY_ALIAS = "dev.cobyte.mobile.device-pop";
const DEEP_LINK_PREFIX = "cobyte://open";

function deepLinkFor(target: PushNotificationPayload["target"]): string {
  const params = new URLSearchParams();
  if (target.hostId) params.set("host", target.hostId);
  if (target.threadId) params.set("thread", target.threadId);
  if (target.requestId) params.set("request", target.requestId);
  if (target.view) params.set("view", target.view);
  const query = params.toString();
  return query ? `${DEEP_LINK_PREFIX}?${query}` : DEEP_LINK_PREFIX;
}

/** Map a host-pushed surface event onto the native generic slots. Unsupported events are no-ops. */
export async function dispatchSurfaceEvent<E extends SurfaceEventName>(
  plugins: NativeSurfacePlugins,
  name: E,
  payload: SurfaceEvents[E],
): Promise<void> {
  switch (name) {
    case "surface.widget": {
      const widget = payload as SurfaceEvents["surface.widget"];
      await plugins.surface.setWidgetSlot({
        kind: "statusSummary",
        title: widget.title,
        value: widget.value,
      });
      return;
    }
    case "surface.liveStatus": {
      const status = payload as SurfaceEvents["surface.liveStatus"];
      const kind: WidgetSlotKind = status.pending > 0 ? "pendingApprovals" : "statusSummary";
      await plugins.surface.setWidgetSlot({
        kind,
        title: status.pending > 0 ? "Approvals" : "Running",
        value: String(status.pending > 0 ? status.pending : status.running),
      });
      return;
    }
    case "surface.push": {
      const push = payload as SurfaceEvents["surface.push"];
      await plugins.surface.setWidgetSlot({
        kind: "quickActions",
        title: push.title,
        value: push.body ?? "",
        deepLink: deepLinkFor(push.target),
      });
      return;
    }
    case "surface.notify":
      // Foreground notifications render in the web layer; the native shell stays silent.
      return;
  }
}

export interface PushRegistration {
  readonly token: string;
  readonly publicKeySpki: string;
  readonly hardwareBacked: boolean;
}

/** Request notification permission, register with APNs and ensure the device PoP key exists. */
export async function registerDevicePush(
  plugins: NativeSurfacePlugins,
): Promise<PushRegistration | null> {
  const { granted } = await plugins.notifications.requestAuthorization();
  if (!granted) return null;
  const [{ token }, key] = await Promise.all([
    plugins.notifications.registerForPush(),
    plugins.secureKey.ensureKey({ alias: DEVICE_KEY_ALIAS }),
  ]);
  return { token, publicKeySpki: key.publicKeySpki, hardwareBacked: key.hardwareBacked };
}

/** Gate high-risk approvals behind biometrics; anything but `granted` blocks. */
export async function confirmWithBiometrics(
  plugins: NativeSurfacePlugins,
  reason: string,
): Promise<boolean> {
  const { result } = await plugins.secureKey.authenticate({ reason });
  return result === "granted";
}

/** Sign a request payload with the hardware-backed device key. */
export async function signWithDeviceKey(
  plugins: NativeSurfacePlugins,
  payloadBase64: string,
  requireBiometric = false,
): Promise<string> {
  const { signature } = await plugins.secureKey.sign({
    alias: DEVICE_KEY_ALIAS,
    payload: payloadBase64,
    requireBiometric,
  });
  return signature;
}
