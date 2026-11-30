const NOOP_AUTH_PROMPT = { openAuthPrompt: () => {} } as const;

/** Local-first no-op replacement after retiring commercial Clerk sign-in prompts. */
// oxlint-disable-next-line cobyte/no-hookless-use-function -- Stable constant local-first compatibility stub after retiring commercial Clerk.
export function useCoByteConnectAuthPrompt() {
  return NOOP_AUTH_PROMPT;
}
