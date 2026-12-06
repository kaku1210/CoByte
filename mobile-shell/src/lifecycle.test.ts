import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { createLinkLifecycle, nextLinkState } from "./lifecycle.ts";

NodeTest.test("backgrounding enters BACKGROUND_SLEEP from every state", () => {
  for (const state of ["IDLE", "REQ_RESP", "ACTIVE_STREAM", "BACKGROUND_SLEEP"] as const) {
    NodeAssert.equal(nextLinkState(state, { type: "BACKGROUNDED" }), "BACKGROUND_SLEEP");
  }
});

NodeTest.test("foreground transitions follow the documented table", () => {
  NodeAssert.equal(nextLinkState("IDLE", { type: "USER_ACTION" }), "REQ_RESP");
  NodeAssert.equal(
    nextLinkState("REQ_RESP", { type: "RESPONSE_DONE", hasRunningThread: true }),
    "ACTIVE_STREAM",
  );
  NodeAssert.equal(
    nextLinkState("REQ_RESP", { type: "RESPONSE_DONE", hasRunningThread: false }),
    "IDLE",
  );
  NodeAssert.equal(nextLinkState("ACTIVE_STREAM", { type: "STREAM_ENDED" }), "IDLE");
  NodeAssert.equal(nextLinkState("BACKGROUND_SLEEP", { type: "USER_ACTION" }), "BACKGROUND_SLEEP");
  NodeAssert.equal(nextLinkState("BACKGROUND_SLEEP", { type: "FOREGROUNDED" }), "IDLE");
});

NodeTest.test("hooks fire once per sleep/resume edge", () => {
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
  NodeAssert.equal(lifecycle.state(), "BACKGROUND_SLEEP");
  listener(true);
  lifecycle.dispose();
  NodeAssert.deepEqual(calls, ["sleep", "resume", "unsubscribe"]);
});
