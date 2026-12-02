import { App } from "@capacitor/app";

import type { AppStateSource } from "./lifecycle.ts";

/** Capacitor `appStateChange` adapter feeding the BACKGROUND_SLEEP state machine. */
export const capacitorAppState: AppStateSource = {
  onAppStateChange(listener) {
    const handle = App.addListener("appStateChange", ({ isActive }) => listener(isActive));
    return () => void handle.then((registered) => registered.remove());
  },
};
