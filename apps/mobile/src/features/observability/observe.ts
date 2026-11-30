import { Observe } from "expo-observe";

/** Mobile crash report uploading is removed in CoByte. */
export const crashReportingAvailable = false;

export async function setCrashReportsEnabled(_enabled: boolean) {
  Observe.configure({ dispatchingEnabled: false });
}

Observe.configure({ dispatchingEnabled: false });
