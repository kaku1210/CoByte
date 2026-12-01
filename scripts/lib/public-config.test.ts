// @effect-diagnostics nodeBuiltinImport:off - Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { resolveIdentityDomain, loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("scopes custom sign-in hosts and hosted tenants to their own domains", () => {
    expect(resolveIdentityDomain("pk_live_" + btoa("clerk.example.com$"))).toBe("example.com");
    expect(resolveIdentityDomain("pk_live_" + btoa("tenant.clerk.accounts.dev$"))).toBe(
      "tenant.clerk.accounts.dev",
    );
    expect(resolveIdentityDomain("pk_live_%")).toBe("");
  });
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "COBYTE_CLERK_PUBLISHABLE_KEY=pk_root\nCOBYTE_CLERK_JWT_TEMPLATE=template_root\nCOBYTE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_root\nCOBYTE_RELAY_URL=https://root.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "COBYTE_CLERK_PUBLISHABLE_KEY=pk_local\nCOBYTE_CLERK_JWT_TEMPLATE=template_local\nCOBYTE_CLERK_CLI_OAUTH_CLIENT_ID=oauth_local\nCOBYTE_RELAY_URL=https://local.example.test\n",
    );

    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).COBYTE_RELAY_URL).toBe(
      "https://local.example.test",
    );
    expect(
      loadRepoEnv({
        baseEnv: {
          COBYTE_CLERK_PUBLISHABLE_KEY: "pk_ci",
          COBYTE_CLERK_JWT_TEMPLATE: "template_ci",
          COBYTE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
          COBYTE_RELAY_URL: "https://ci.example.test",
        },
        repoRoot,
      }),
    ).toMatchObject({
      COBYTE_IDENTITY_PUBLISHABLE_KEY: "pk_ci",
      VITE_IDENTITY_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      COBYTE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      COBYTE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_ci",
      VITE_CLERK_PUBLISHABLE_KEY: "pk_ci",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_ci",
      COBYTE_CLERK_JWT_TEMPLATE: "template_ci",
      VITE_CLERK_JWT_TEMPLATE: "template_ci",
      EXPO_PUBLIC_CLERK_JWT_TEMPLATE: "template_ci",
      COBYTE_RELAY_URL: "https://ci.example.test",
      VITE_COBYTE_RELAY_URL: "https://ci.example.test",
    });
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
