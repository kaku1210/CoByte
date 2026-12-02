import { expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

it("ignores hosted relay settings left in a source build", () => {
  vi.stubEnv("VITE_COBYTE_RELAY_URL", "https://relay.example.test");
  vi.stubEnv("VITE_IDENTITY_PUBLISHABLE_KEY", "pk_test_legacy");
  vi.stubEnv("VITE_IDENTITY_JWT_TEMPLATE", "legacy");
  try {
    expect(hasCloudPublicConfig()).toBe(false);
    expect(resolveCloudPublicConfig().relayUrl).toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
});
