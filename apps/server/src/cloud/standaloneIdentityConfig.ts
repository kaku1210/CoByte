/** Import historical standalone CLI settings before loading the command runtime. */
export function applyStandaloneIdentityConfig(env: Record<string, string | undefined>) {
  if (!env.COBYTE_IDENTITY_PUBLISHABLE_KEY?.trim() && env.COBYTE_CLERK_PUBLISHABLE_KEY?.trim()) {
    env.COBYTE_IDENTITY_PUBLISHABLE_KEY = env.COBYTE_CLERK_PUBLISHABLE_KEY;
  }
  if (
    !env.COBYTE_IDENTITY_CLI_OAUTH_CLIENT_ID?.trim() &&
    env.COBYTE_CLERK_CLI_OAUTH_CLIENT_ID?.trim()
  ) {
    env.COBYTE_IDENTITY_CLI_OAUTH_CLIENT_ID = env.COBYTE_CLERK_CLI_OAUTH_CLIENT_ID;
  }
}
