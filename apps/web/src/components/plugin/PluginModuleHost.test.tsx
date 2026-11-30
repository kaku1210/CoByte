import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import type { UiModuleManifest } from "@cobyte/plugin-ui-renderer/moduleProtocol";

import { PluginModuleHost } from "./PluginModuleHost";

describe("PluginModuleHost (Wave 2c)", () => {
  it("routes untrusted/community modules strictly into Track-2 PluginSandboxFrame (sandbox=allow-scripts)", () => {
    const communityManifest: UiModuleManifest = {
      pluginId: "community.widget",
      version: "1.0.0",
      entryPath: "widget.mjs",
      trust: "community",
      surfaces: ["desktop-web"],
      assets: [{ path: "widget.mjs", sha256: "a".repeat(64), kind: "esm" }],
    };

    const html = renderToStaticMarkup(
      <PluginModuleHost
        manifest={communityManifest}
        title="Community Widget"
        basePath="http://127.0.0.1:3773"
      />,
    );

    expect(html).toContain("<iframe");
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).not.toContain('data-cobyte-plugin-module="community.widget"');
  });

  it("mounts trusted first-party official/builtin modules inside the verified ESM host container", () => {
    const officialManifest: UiModuleManifest = {
      pluginId: "official.scm-github",
      version: "1.0.0",
      entryPath: "panel.mjs",
      trust: "official",
      surfaces: ["desktop-web", "mobile-pwa"],
      assets: [{ path: "panel.mjs", sha256: "b".repeat(64), kind: "esm" }],
    };

    const html = renderToStaticMarkup(
      <PluginModuleHost
        manifest={officialManifest}
        title="GitHub Panel"
        basePath="http://127.0.0.1:3773"
      />,
    );

    expect(html).toContain('data-cobyte-plugin-module="official.scm-github"');
    expect(html).toContain('data-cobyte-plugin-module-state="loading"');
    expect(html).not.toContain("<iframe");
  });
});
