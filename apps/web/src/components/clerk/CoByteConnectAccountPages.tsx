import type { ReactNode } from "react";

export type CoByteConnectAccountPageUrl = "mobile-clients" | "t3-connect" | "cobyte-chat";

const NOOP_ACCOUNT_PAGE: {
  readonly open: ((page?: CoByteConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} = { open: null, portals: null };

/** Local-first no-op replacement after retiring commercial Clerk account portals. */
// oxlint-disable-next-line cobyte/no-hookless-use-function -- Stable constant local-first compatibility stub after retiring commercial Clerk.
export function useCoByteConnectAccountPage(): {
  readonly open: ((page?: CoByteConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} {
  return NOOP_ACCOUNT_PAGE;
}
