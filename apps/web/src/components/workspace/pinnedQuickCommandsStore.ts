import {
  addPinnedQuickCommand,
  createDefaultPinnedQuickCommandsState,
  decodePersistedPinnedQuickCommands,
  movePinnedQuickCommand,
  PINNED_QUICK_COMMANDS_STORAGE_KEY,
  PINNED_QUICK_COMMANDS_VERSION,
  removePinnedQuickCommand,
  reorderPinnedQuickCommands,
  togglePinQuickCommand,
  updatePinnedQuickCommand,
  type PinnedQuickCommandDraft,
  type PinnedQuickCommandsState,
} from "@cobyte/client-runtime/state/pinned-quick-commands";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "~/lib/storage";

interface PinnedQuickCommandsStoreState {
  state: PinnedQuickCommandsState;
  addCommand: (draft: PinnedQuickCommandDraft) => boolean;
  updateCommand: (id: string, draft: PinnedQuickCommandDraft) => void;
  removeCommand: (id: string) => void;
  togglePin: (id: string) => void;
  reorderCommands: (activeId: string, overId: string) => void;
  moveCommand: (id: string, direction: -1 | 1) => void;
  resetDefaults: () => void;
}

function resolveBrowserStorage() {
  return resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);
}

export const usePinnedQuickCommandsStore = create<PinnedQuickCommandsStoreState>()(
  persist(
    (set, get) => ({
      state: createDefaultPinnedQuickCommandsState(),
      addCommand: (draft) => {
        const current = get().state;
        const next = addPinnedQuickCommand(current, draft);
        if (next === current) return false;
        set({ state: next });
        return true;
      },
      updateCommand: (id, draft) =>
        set((current) => {
          const next = updatePinnedQuickCommand(current.state, id, draft);
          return next === current.state ? current : { state: next };
        }),
      removeCommand: (id) =>
        set((current) => {
          const next = removePinnedQuickCommand(current.state, id);
          return next === current.state ? current : { state: next };
        }),
      togglePin: (id) =>
        set((current) => {
          const next = togglePinQuickCommand(current.state, id);
          return next === current.state ? current : { state: next };
        }),
      reorderCommands: (activeId, overId) =>
        set((current) => {
          const next = reorderPinnedQuickCommands(current.state, activeId, overId);
          return next === current.state ? current : { state: next };
        }),
      moveCommand: (id, direction) =>
        set((current) => {
          const next = movePinnedQuickCommand(current.state, id, direction);
          return next === current.state ? current : { state: next };
        }),
      resetDefaults: () => set({ state: createDefaultPinnedQuickCommandsState() }),
    }),
    {
      name: PINNED_QUICK_COMMANDS_STORAGE_KEY,
      version: PINNED_QUICK_COMMANDS_VERSION,
      storage: createJSONStorage(resolveBrowserStorage),
      partialize: (store) => ({ state: store.state }),
      merge: (persisted, current) => ({
        ...current,
        state: decodePersistedPinnedQuickCommands(
          (persisted as { readonly state?: unknown } | undefined)?.state,
        ),
      }),
    },
  ),
);
