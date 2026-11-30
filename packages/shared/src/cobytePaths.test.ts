// @effect-diagnostics nodeBuiltinImport:off -- Unit test passes node:path.posix.join into pure path helpers.
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  COBYTE_AUMID_DEV,
  COBYTE_AUMID_PROD,
  COBYTE_BRAND_NAME,
  COBYTE_GITHUB_REPOSITORY,
  COBYTE_HOME_DIR_NAME,
  COBYTE_HOME_ENV_VAR,
  COBYTE_PROTOCOL_SCHEME,
  COBYTE_WEBSITE_URL,
  resolveCoByteDirectoryLayout,
  resolveLegacyReadOnlyImportCandidates,
} from "./cobytePaths.ts";

describe("cobytePaths", () => {
  it("defines independent CoByte identity constants", () => {
    assert.equal(COBYTE_BRAND_NAME, "CoByte");
    assert.equal(COBYTE_WEBSITE_URL, "https://cobyte.didyou.eat");
    assert.equal(COBYTE_PROTOCOL_SCHEME, "cobyte");
    assert.equal(COBYTE_HOME_DIR_NAME, ".cobyte");
    assert.equal(COBYTE_HOME_ENV_VAR, "COBYTE_HOME");
    assert.equal(COBYTE_AUMID_PROD, "dev.cobyte.desktop");
    assert.equal(COBYTE_AUMID_DEV, "dev.cobyte.desktop.dev");
    assert.equal(COBYTE_GITHUB_REPOSITORY, "kaku1210/CoByte");
  });

  it("resolves isolated ~/.cobyte plugin and audit directories", () => {
    const layout = resolveCoByteDirectoryLayout("/Users/alice/.cobyte", NodePath.posix.join);
    assert.deepStrictEqual(layout, {
      baseDir: "/Users/alice/.cobyte",
      pluginsDir: "/Users/alice/.cobyte/plugins",
      pluginsDevDir: "/Users/alice/.cobyte/plugins-dev",
      pluginsConfigPath: "/Users/alice/.cobyte/plugins.yml",
      pluginsDataDir: "/Users/alice/.cobyte/plugins-data",
      auditDir: "/Users/alice/.cobyte/audit",
      artifactsDir: "/Users/alice/.cobyte/artifacts",
    });
  });

  it("enumerates read-only legacy import candidates without pointing into ~/.cobyte", () => {
    const candidates = resolveLegacyReadOnlyImportCandidates("/Users/alice", NodePath.posix.join);
    assert.equal(candidates.length, 3);
    assert.equal(candidates[0]?.sourceBrand, "bytedock");
    assert.equal(candidates[0]?.baseDir, "/Users/alice/.bytedock");
    assert.equal(candidates[0]?.settingsPath, "/Users/alice/.bytedock/userdata/settings.json");
    assert.equal(
      candidates[0]?.keybindingsPath,
      "/Users/alice/.bytedock/userdata/keybindings.json",
    );
    assert.equal(candidates[1]?.sourceBrand, "t3-plus");
    assert.equal(candidates[1]?.settingsPath, "/Users/alice/.t3-plus/userdata/settings.json");
    assert.equal(candidates[2]?.sourceBrand, "t3");
    assert.equal(candidates[2]?.settingsPath, "/Users/alice/.t3/userdata/settings.json");
  });
});
