import { setManagedRelaySession } from "@cobyte/client-runtime/relay";
import type { ReactNode } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";

export interface LocalManagedAuthState {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly getToken: (options?: unknown) => Promise<string | null>;
}

export interface LocalManagedClerkClient {
  readonly status: "ready" | "error";
  readonly openSignIn: (props?: unknown) => void;
  readonly openUserProfile: (props?: unknown) => void;
  readonly signOut: (options?: unknown) => Promise<void>;
}

const SIGNED_OUT_AUTH: LocalManagedAuthState = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  getToken: async () => null,
};

const LOCAL_CLERK_CLIENT: LocalManagedClerkClient = {
  status: "ready",
  openSignIn: () => {},
  openUserProfile: () => {},
  signOut: async () => {},
};

/** Local-first auth hook replacing commercial Clerk in CoByte desktop/web builds. */
// oxlint-disable-next-line cobyte/no-hookless-use-function -- Stable constant local-first compatibility stub after retiring commercial Clerk.
export function useAuth(_options?: unknown): LocalManagedAuthState {
  return SIGNED_OUT_AUTH;
}

/** Local-first client hook replacing commercial Clerk in CoByte desktop/web builds. */
// oxlint-disable-next-line cobyte/no-hookless-use-function -- Stable constant local-first compatibility stub after retiring commercial Clerk.
export function useClerk(): LocalManagedClerkClient {
  return LOCAL_CLERK_CLIENT;
}

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
  });
}

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  return children;
}
