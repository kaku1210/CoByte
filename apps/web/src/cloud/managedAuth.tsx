import { setManagedRelaySession } from "@cobyte/client-runtime/relay";
import type { ReactNode } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";

export interface LocalManagedAuthState {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly getToken: (options?: unknown) => Promise<string | null>;
}

export interface LocalManagedIdentityClient {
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

const LOCAL_IDENTITY_CLIENT: LocalManagedIdentityClient = {
  status: "ready",
  openSignIn: () => {},
  openUserProfile: () => {},
  signOut: async () => {},
};

/** Local-first auth hook replacing hosted identity in CoByte desktop/web builds. */
// oxlint-disable-next-line cobyte/no-hookless-use-function -- Stable constant local-first compatibility stub after retiring hosted identity.
export function useAuth(_options?: unknown): LocalManagedAuthState {
  return SIGNED_OUT_AUTH;
}

/** Local-first client hook replacing hosted identity in CoByte desktop/web builds. */
// oxlint-disable-next-line cobyte/no-hookless-use-function -- Stable constant local-first compatibility stub after retiring hosted identity.
export function useIdentityClient(): LocalManagedIdentityClient {
  return LOCAL_IDENTITY_CLIENT;
}

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readIdentityToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readIdentityToken,
  });
}

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  return children;
}
