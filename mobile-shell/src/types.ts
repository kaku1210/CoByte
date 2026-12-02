// Local mirrors of the @cobyte/surface-bridge event contract (read-only reference).
// The shell lives outside the pnpm workspace, so the types are duplicated structurally.

export type RemoteDeepLinkView = "thread" | "approval" | "plugins";

export interface RemoteDeepLinkTarget {
  readonly hostId?: string;
  readonly threadId?: string;
  readonly view?: RemoteDeepLinkView;
  readonly requestId?: string;
}

export interface PushNotificationPayload {
  readonly title: string;
  readonly body?: string;
  readonly tag?: string;
  readonly target: RemoteDeepLinkTarget;
}

export interface SurfaceEvents {
  "surface.notify": {
    readonly title: string;
    readonly body?: string;
    readonly threadId?: string;
    readonly requestId?: string;
  };
  "surface.liveStatus": { readonly running: number; readonly pending: number };
  "surface.widget": { readonly title: string; readonly value: string };
  "surface.push": PushNotificationPayload;
}

export type SurfaceEventName = keyof SurfaceEvents;

/** Events this shell can deliver natively (notifications, widgets, Live Activity, push). */
export const SHELL_SUPPORTED_EVENTS = [
  "surface.notify",
  "surface.liveStatus",
  "surface.widget",
  "surface.push",
] as const satisfies readonly SurfaceEventName[];

/** The three generic WidgetKit slot templates compiled into the shell. */
export type WidgetSlotKind = "statusSummary" | "pendingApprovals" | "quickActions";

export interface WidgetSlotPayload {
  readonly kind: WidgetSlotKind;
  readonly title: string;
  readonly value: string;
  /** Host/plugin-driven tap route, e.g. `cobyte://open?view=approval`. */
  readonly deepLink?: string;
}

export interface LiveActivityPayload {
  readonly title: string;
  readonly badge: string;
  /** 0..1 */
  readonly progress: number;
  readonly stepText: string;
  readonly deepLink?: string;
}

export interface SecureKeyInfo {
  readonly publicKeySpki: string;
  readonly hardwareBacked: boolean;
}

export type BiometricResult = "granted" | "denied" | "unavailable";

export interface NotificationReplyEvent {
  readonly actionId: "approve" | "reject" | "reply";
  readonly requestId?: string;
  readonly threadId?: string;
  readonly text?: string;
}
