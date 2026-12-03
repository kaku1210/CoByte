import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { OpenCodeDriver } from "./server/driver.ts";
import * as OpenCodeRuntime from "./server/OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./server/OpenCodeServerLedger.ts";

export function makeDriver(host: {
  readonly stateDir: string;
  readonly scope: Scope.Scope;
  readonly memo: Layer.MemoMap;
}) {
  const services = Layer.buildWithMemoMap(
    OpenCodeRuntime.layer.pipe(
      Layer.provide(OpenCodeServerLedger.layer({ stateDir: host.stateDir })),
    ),
    host.memo,
    host.scope,
  );
  return {
    ...OpenCodeDriver,
    create: (input: Parameters<typeof OpenCodeDriver.create>[0]) =>
      services.pipe(
        Effect.flatMap((context) =>
          OpenCodeDriver.create(input).pipe(Effect.provideContext(context)),
        ),
      ),
  };
}
