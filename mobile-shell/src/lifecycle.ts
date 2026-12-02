// Four-state runtime from docs/cobyte/10-remote-client-and-relay-architecture.md section 6.1.
export type LinkState = "IDLE" | "REQ_RESP" | "ACTIVE_STREAM" | "BACKGROUND_SLEEP";

export type LinkEvent =
  | { readonly type: "USER_ACTION" }
  | { readonly type: "RESPONSE_DONE"; readonly hasRunningThread: boolean }
  | { readonly type: "STREAM_ENDED" }
  | { readonly type: "BACKGROUNDED" }
  | { readonly type: "FOREGROUNDED" };

/** Pure transition table. BACKGROUNDED always wins so the shell never polls in the background. */
export function nextLinkState(state: LinkState, event: LinkEvent): LinkState {
  if (event.type === "BACKGROUNDED") return "BACKGROUND_SLEEP";
  switch (state) {
    case "BACKGROUND_SLEEP":
      return event.type === "FOREGROUNDED" ? "IDLE" : state;
    case "IDLE":
      return event.type === "USER_ACTION" ? "REQ_RESP" : state;
    case "REQ_RESP":
      if (event.type === "RESPONSE_DONE") return event.hasRunningThread ? "ACTIVE_STREAM" : "IDLE";
      return state;
    case "ACTIVE_STREAM":
      return event.type === "STREAM_ENDED" ? "IDLE" : state;
  }
}

export interface AppStateSource {
  /** Subscribe to foreground/background changes; returns an unsubscribe function. */
  onAppStateChange(listener: (isActive: boolean) => void): () => void;
}

export interface LinkLifecycleHooks {
  /** Stop heartbeats and streams immediately: BACKGROUND_SLEEP means zero timers and zero requests. */
  readonly onEnterBackgroundSleep: () => void;
  /** Send exactly one incremental `hb` sync when returning to the foreground. */
  readonly onResumeForeground: () => void;
}

export interface LinkLifecycle {
  readonly state: () => LinkState;
  readonly dispatch: (event: LinkEvent) => LinkState;
  readonly dispose: () => void;
}

export function createLinkLifecycle(
  source: AppStateSource,
  hooks: LinkLifecycleHooks,
): LinkLifecycle {
  let state: LinkState = "IDLE";
  const dispatch = (event: LinkEvent): LinkState => {
    const previous = state;
    state = nextLinkState(state, event);
    if (previous !== "BACKGROUND_SLEEP" && state === "BACKGROUND_SLEEP") {
      hooks.onEnterBackgroundSleep();
    } else if (previous === "BACKGROUND_SLEEP" && state !== "BACKGROUND_SLEEP") {
      hooks.onResumeForeground();
    }
    return state;
  };
  const unsubscribe = source.onAppStateChange((isActive) =>
    dispatch({ type: isActive ? "FOREGROUNDED" : "BACKGROUNDED" }),
  );
  return { state: () => state, dispatch, dispose: unsubscribe };
}
