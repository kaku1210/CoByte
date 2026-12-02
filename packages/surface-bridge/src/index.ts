import type { UiModuleHostCapabilities } from "@cobyte/plugin-ui-renderer/moduleProtocol";

export const REMOTE_UI_MODULE_IDS = [
  "ui.diff-viewer",
  "ui.quick-commands",
  "ui.media-viewer",
  "ui.terminal-lite",
  "ui.doc-pdf",
  "ui.doc-office",
  "ui.math-mermaid",
  "ui.decision-deck",
] as const;

export type RemoteUiModuleId = (typeof REMOTE_UI_MODULE_IDS)[number];

export interface RemoteUiModuleDescriptor {
  readonly id: RemoteUiModuleId;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly entryPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export type PushPermissionState = "default" | "granted" | "denied" | "unsupported";

export interface WebPushSubscriptionPayload {
  readonly endpoint: string;
  readonly expirationTime?: number | null;
  readonly keys: {
    readonly p256dh: string;
    readonly auth: string;
  };
  readonly privacyMode?: "redacted" | "preview";
}

export interface RemoteDeepLinkTarget {
  readonly hostId?: string;
  readonly threadId?: string;
  readonly view?: "thread" | "approval" | "plugins";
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

export interface SurfaceCapabilities extends UiModuleHostCapabilities {
  readonly supports: readonly (keyof SurfaceEvents)[];
}

/** Advertise only the capabilities both the host and this surface implement. */
export function negotiateSurface(
  host: SurfaceCapabilities,
  supported: readonly (keyof SurfaceEvents)[],
): SurfaceCapabilities {
  return {
    ...host,
    supports: host.supports.filter((capability) => supported.includes(capability)),
  };
}

const SAFE_TOKEN = /^[A-Za-z0-9._:@-]{1,160}$/u;
const SAFE_KEY = /^[A-Za-z0-9+/_=-]{16,256}$/u;

function cleanToken(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !SAFE_TOKEN.test(trimmed)) return undefined;
  return trimmed;
}

/** Parse a remote deep-link query string or URL into a validated navigation target. */
export function parseRemoteDeepLink(input: string): RemoteDeepLinkTarget | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let search = "";
  if (trimmed.includes("://")) {
    try {
      search = new URL(trimmed).search;
    } catch {
      return null;
    }
  } else {
    const queryStart = trimmed.indexOf("?");
    search = queryStart >= 0 ? trimmed.slice(queryStart) : trimmed;
  }
  const params = new URLSearchParams(search);
  const hostId = cleanToken(params.get("host"));
  const threadId = cleanToken(params.get("thread"));
  const requestId = cleanToken(params.get("request"));
  const rawView = params.get("view")?.trim();
  const view =
    rawView === "thread" || rawView === "approval" || rawView === "plugins"
      ? rawView
      : requestId
        ? "approval"
        : threadId
          ? "thread"
          : undefined;
  if (!hostId && !threadId && !requestId && !view) return null;
  return {
    ...(hostId ? { hostId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(view ? { view } : {}),
  };
}

/** Build a relative deep-link URL safe for service-worker notification clicks. */
export function buildRemoteDeepLink(target: RemoteDeepLinkTarget, basePath = "./"): string {
  const params = new URLSearchParams();
  const hostId = cleanToken(target.hostId);
  const threadId = cleanToken(target.threadId);
  const requestId = cleanToken(target.requestId);
  if (hostId) params.set("host", hostId);
  if (threadId) params.set("thread", threadId);
  if (requestId) params.set("request", requestId);
  if (target.view) params.set("view", target.view);
  const qs = params.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

/** Validate a Web Push subscription before storing or forwarding it to a relay/host. */
export function validatePushSubscription(input: unknown): WebPushSubscriptionPayload {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid push subscription payload.");
  }
  const candidate = input as Record<string, unknown>;
  if (
    typeof candidate.endpoint !== "string" ||
    !candidate.endpoint.trim() ||
    candidate.endpoint.length > 2048
  ) {
    throw new Error("Push subscription endpoint is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate.endpoint.trim());
  } catch {
    throw new Error("Push subscription endpoint is not a valid URL.");
  }
  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (
    parsed.username ||
    parsed.password ||
    (parsed.protocol !== "https:" && !(isLoopback && parsed.protocol === "http:"))
  ) {
    throw new Error("Push subscription endpoint must use HTTPS without embedded credentials.");
  }
  const keys = candidate.keys;
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) {
    throw new Error("Push subscription keys are required.");
  }
  const { p256dh, auth } = keys as Record<string, unknown>;
  if (
    typeof p256dh !== "string" ||
    !SAFE_KEY.test(p256dh.trim()) ||
    typeof auth !== "string" ||
    !SAFE_KEY.test(auth.trim())
  ) {
    throw new Error("Push subscription keys are malformed.");
  }
  const expirationTime =
    candidate.expirationTime === null || candidate.expirationTime === undefined
      ? null
      : typeof candidate.expirationTime === "number" && Number.isFinite(candidate.expirationTime)
        ? candidate.expirationTime
        : (() => {
            throw new Error("Push subscription expirationTime is invalid.");
          })();
  const privacyMode = candidate.privacyMode === "preview" ? "preview" : "redacted";
  return {
    endpoint: parsed.href,
    expirationTime,
    keys: { p256dh: p256dh.trim(), auth: auth.trim() },
    privacyMode,
  };
}
