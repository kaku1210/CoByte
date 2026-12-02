import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as ManagedRelay from "./managedRelay.ts";

it.effect("refuses cached account credentials without a network transport", () =>
  Effect.gen(function* () {
    const client = yield* ManagedRelay.ManagedRelayClient;
    expect(client.relayUrl).toBeNull();
    const error = yield* client
      .listEnvironments({ identityToken: "retired-account" })
      .pipe(Effect.flip);
    expect(error._tag).toBe("ManagedRelayRetiredError");
  }).pipe(Effect.provide(ManagedRelay.layer)),
);
