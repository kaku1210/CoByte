import { useSyncExternalStore } from "react";

export type V2PopoverId =
  | "appearance"
  | "branch"
  | "more"
  | "composer-plus"
  | "composer-model"
  | "composer-queue"
  | null;

let activePopover: V2PopoverId = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function getV2ActivePopover(): V2PopoverId {
  return activePopover;
}

export function closeV2Popover(): void {
  if (activePopover === null) return;
  activePopover = null;
  emit();
}

export function toggleV2Popover(id: Exclude<V2PopoverId, null>): void {
  activePopover = activePopover === id ? null : id;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useV2ActivePopover(): V2PopoverId {
  return useSyncExternalStore(subscribe, getV2ActivePopover, getV2ActivePopover);
}
