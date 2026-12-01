// @effect-diagnostics nodeBuiltinImport:off - Build bootstrap reads optional root env files before an Effect runtime exists.
import { identityFrontendApiHostnameFromPublishableKey } from "@cobyte/shared/relayAuth";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

/** Scope a custom sign-in host to its application domain and hosted tenants to their own hostname. */
export function resolveIdentityDomain(key: string): string {
  if (!key.startsWith("pk_live_")) return "";
  try {
    return identityFrontendApiHostnameFromPublishableKey(key).replace(/^clerk\./u, "");
  } catch {
    return "";
  }
}

export interface CoBytePublicConfig {
  readonly clerkPublishableKey: string | undefined;
  readonly clerkJwtTemplate: string | undefined;
  readonly clerkCliOAuthClientId: string | undefined;
  readonly relayUrl: string | undefined;
}

type Environment = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
}: {
  readonly baseEnv?: Environment;
  readonly repoRoot?: string;
} = {}): Record<string, string | undefined> {
  const rootEnv = readEnvFile(NodePath.join(repoRoot, ".env"));
  const localEnv = readEnvFile(NodePath.join(repoRoot, ".env.local"));
  const config = resolvePublicConfig(baseEnv, localEnv, rootEnv);

  return {
    ...rootEnv,
    ...localEnv,
    ...baseEnv,
    ...(config.clerkPublishableKey
      ? {
          COBYTE_IDENTITY_PUBLISHABLE_KEY: config.clerkPublishableKey,
          VITE_IDENTITY_PUBLISHABLE_KEY: config.clerkPublishableKey,
          COBYTE_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
          VITE_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
          EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
        }
      : {}),
    ...(config.clerkJwtTemplate
      ? {
          COBYTE_IDENTITY_JWT_TEMPLATE: config.clerkJwtTemplate,
          VITE_IDENTITY_JWT_TEMPLATE: config.clerkJwtTemplate,
          COBYTE_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
          VITE_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
          EXPO_PUBLIC_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
        }
      : {}),
    ...(config.clerkCliOAuthClientId
      ? {
          COBYTE_IDENTITY_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
          VITE_IDENTITY_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
          COBYTE_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
          VITE_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
        }
      : {}),
    ...(config.relayUrl
      ? {
          COBYTE_RELAY_URL: config.relayUrl,
          VITE_COBYTE_RELAY_URL: config.relayUrl,
        }
      : {}),
  };
}

function resolvePublicConfig(...sources: readonly Environment[]): CoBytePublicConfig {
  return {
    clerkPublishableKey: firstNonEmpty(
      sources,
      "COBYTE_IDENTITY_PUBLISHABLE_KEY",
      "VITE_IDENTITY_PUBLISHABLE_KEY",
      "COBYTE_CLERK_PUBLISHABLE_KEY",
      "VITE_CLERK_PUBLISHABLE_KEY",
      "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
    ),
    clerkJwtTemplate: firstNonEmpty(
      sources,
      "COBYTE_IDENTITY_JWT_TEMPLATE",
      "VITE_IDENTITY_JWT_TEMPLATE",
      "COBYTE_CLERK_JWT_TEMPLATE",
      "VITE_CLERK_JWT_TEMPLATE",
      "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
    ),
    clerkCliOAuthClientId: firstNonEmpty(
      sources,
      "COBYTE_IDENTITY_CLI_OAUTH_CLIENT_ID",
      "VITE_IDENTITY_CLI_OAUTH_CLIENT_ID",
      "COBYTE_CLERK_CLI_OAUTH_CLIENT_ID",
      "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
    ),
    relayUrl: firstNonEmpty(sources, "COBYTE_RELAY_URL", "VITE_COBYTE_RELAY_URL"),
  };
}

function firstNonEmpty(sources: readonly Environment[], ...names: readonly string[]) {
  for (const source of sources) {
    for (const name of names) {
      const value = source[name]?.trim();
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
