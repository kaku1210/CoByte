import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { CursorDriver } from "./server/driver.ts";
import * as CursorAgentSdkProcessRunner from "./server/CursorAgentSdkProcessRunner.ts";
import * as CursorSdk from "./server/CursorSdk.ts";
import * as CursorUsageAccounts from "./server/CursorUsageAccounts.ts";
import * as CursorAccountReader from "./server/CursorAccountReader.ts";

export function makeDriver(host: {
  readonly worker: string;
  readonly command: string;
  readonly executable: boolean;
  readonly registerProcess?: ((pid: number) => () => void) | undefined;
  readonly memo: Layer.MemoMap;
  readonly scope: Scope.Scope;
}) {
  const runtime = Layer.merge(
    CursorSdk.layer,
    CursorAgentSdkProcessRunner.layer(
      Effect.succeed({
        command: host.command,
        args: host.executable ? ["__cursor-sdk-worker", host.worker] : [host.worker],
        registerProcess: host.registerProcess,
      }),
    ),
  );
  const services = Layer.buildWithMemoMap(runtime, host.memo, host.scope);
  const accounts = Layer.buildWithMemoMap(
    CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
    host.memo,
    host.scope,
  );
  const reader = CursorDriver.usage;
  if (reader?.kind !== "scan") throw new Error("Cursor plugin requires its account usage reader.");
  return {
    ...CursorDriver,
    create: (input: Parameters<typeof CursorDriver.create>[0]) =>
      services.pipe(
        Effect.flatMap((context) =>
          CursorDriver.create(input).pipe(Effect.provideContext(context)),
        ),
      ),
    usage: {
      ...reader,
      scan: (input: Parameters<typeof reader.scan>[0]) =>
        accounts.pipe(
          Effect.flatMap((context) => reader.scan(input).pipe(Effect.provideContext(context))),
        ),
    },
  };
}
