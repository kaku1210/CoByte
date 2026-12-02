import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Static-bundle lock: the shell never sets `server.url`, so core frontend code can only come
 * from the integrity-checked `www/` copy of apps/remote/dist.
 */
const config: CapacitorConfig = {
  appId: "dev.cobyte.mobile",
  appName: "CoByte",
  webDir: "www",
  ios: {
    contentInset: "never",
  },
  server: {
    cleartext: false,
    allowNavigation: [],
  },
};

export default config;


