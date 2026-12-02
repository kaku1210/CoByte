import { registerPlugin } from "@capacitor/core";

import type {
  BiometricResult,
  LiveActivityPayload,
  NotificationReplyEvent,
  SecureKeyInfo,
  WidgetSlotPayload,
} from "./types.ts";

/** Keychain / Secure Enclave device identity (CoByteSecureKeyPlugin.swift). */
export interface CoByteSecureKeyPlugin {
  /** Create the P-256 PoP key when missing (Secure Enclave when available) and return its SPKI. */
  ensureKey(options: { alias: string }): Promise<SecureKeyInfo>;
  /** ECDSA-P256-SHA256 signature (base64, DER) over `payload` (base64). Private key never leaves the chip. */
  sign(options: { alias: string; payload: string; requireBiometric?: boolean }): Promise<{
    signature: string;
  }>;
  deleteKey(options: { alias: string }): Promise<void>;
  /** Face ID / Touch ID / passcode gate used for lock-screen and high-risk approval flows. */
  authenticate(options: { reason: string }): Promise<{ result: BiometricResult }>;
}

/** APNs registration and actionable notifications (CoByteNotificationsPlugin.swift). */
export interface CoByteNotificationsPlugin {
  requestAuthorization(): Promise<{ granted: boolean }>;
  /** Registers with APNs; resolves with the hex device token. */
  registerForPush(): Promise<{ token: string }>;
  /** Replay quick replies that arrived while the web layer was not running. */
  consumePendingReplies(): Promise<{ replies: NotificationReplyEvent[] }>;
  addListener(
    eventName: "notificationReply",
    listener: (event: NotificationReplyEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: "deepLink",
    listener: (event: { url: string }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

/** Generic widget / Live Activity data slots (CoByteSurfacePlugin.swift). */
export interface CoByteSurfacePlugin {
  setWidgetSlot(slot: WidgetSlotPayload): Promise<void>;
  startLiveActivity(payload: LiveActivityPayload): Promise<{ activityId: string }>;
  updateLiveActivity(options: { activityId: string; payload: LiveActivityPayload }): Promise<void>;
  endLiveActivity(options: { activityId: string }): Promise<void>;
  /** Drain items the Share Extension left in the App Group container. */
  consumeSharedItems(): Promise<{ items: { kind: "text" | "url" | "image"; value: string }[] }>;
}

export const CoByteSecureKey = registerPlugin<CoByteSecureKeyPlugin>("CoByteSecureKey");
export const CoByteNotifications = registerPlugin<CoByteNotificationsPlugin>("CoByteNotifications");
export const CoByteSurface = registerPlugin<CoByteSurfacePlugin>("CoByteSurface");
