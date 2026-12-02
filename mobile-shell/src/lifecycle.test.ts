import assert from "node:assert/strict";
import test from "node:test";

import { createLinkLifecycle, nextLinkState } from "./lifecycle.ts";

test("backgrounding enters BACKGROUND_SLEEP from every state", () => {
  for (const state of ["IDLE", "REQ_RESP", "ACTIVE_STREAM", "BACKGROUND_SLEEP"] as const) {
    assert.equal(nextLinkState(state, { type: "BACKGROUNDED" }), "BACKGROUND_SLEEP");
  }
});

test("foreground transitions follow the documented table", () => {
  assert.equal(nextLinkState("IDLE", { type: "USER_ACTION" }), "REQ_RESP");
  assert.equal(
    nextLinkState("REQ_RESP", { type: "RESPONSE_DONE", hasRunningThread: true }),
    "ACTIVE_STREAM",
  );
  assert.equal(
    nextLinkState("REQ_RESP", { type: "RESPONSE_DONE", hasRunningThread: false }),
    "IDLE",
  );
  assert.equal(nextLinkState("ACTIVE_STREAM", { type: "STREAM_ENDED" }), "IDLE");
  assert.equal(nextLinkState("BACKGROUND_SLEEP", { type: "USER_ACTION" }), "BACKGROUND_SLEEP");
  assert.equal(nextLinkState("BACKGROUND_SLEEP", { type: "FOREGROUNDED" }), "IDLE");
});

test("hooks fire once per sleep/resume edge", () => {
  let listener: (isActive: boolean) => void = () => {};
  const calls: string[] = [];
  const lifecycle = createLinkLifecycle(
    {
      onAppStateChange: (next) => {
        listener = next;
        return () => calls.push("unsubscribe");
      },
    },
    {
      onEnterBackgroundSleep: () => calls.push("sleep"),
      onResumeForeground: () => calls.push("resume"),
    },
  );
  listener(false);
  listener(false);
  assert.equal(lifecycle.state(), "BACKGROUND_SLEEP");
  listener(true);
  lifecycle.dispose();
  assert.deepEqual(calls, ["sleep", "resume", "unsubscribe"]);
});
