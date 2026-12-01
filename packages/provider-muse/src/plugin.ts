import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { MuseDriver } from "./server/driver.ts";
import * as MuseUsageHome from "./server/MuseUsageHome.ts";

export function makeDriver(host: { readonly memo: Layer.MemoMap; readonly scope: Scope.Scope }) {
  const reader = MuseDriver.usage;
  if (reader?.kind !== "transcripts")
    throw new Error("Muse plugin requires its transcript reader.");
  const services = Layer.buildWithMemoMap(MuseUsageHome.layer, host.memo, host.scope);
  return {
    ...MuseDriver,
    usage: {
      ...reader,
      directories: (...args: Parameters<typeof reader.directories>) =>
        services.pipe(
          Effect.flatMap((context) =>
            reader.directories(...args).pipe(Effect.provideContext(context)),
          ),
        ),
    },
  };
}
