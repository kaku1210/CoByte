import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { COBYTE_PROJECT_FILE_NAME, type CoByteProjectFile } from "@cobyte/contracts";
import { CoByteProjectFileFromJson } from "@cobyte/shared/cobyteProjectFile";

const decodeCoByteProjectFileJson = Schema.decodeEffect(CoByteProjectFileFromJson);

export class CoByteProjectFileLoadError extends Schema.TaggedError<CoByteProjectFileLoadError>()(
  "CoByteProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${COBYTE_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class CoByteProjectFileLoader extends Context.Service<
  CoByteProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<CoByteProjectFile>>;
  }
>()("cobyte/project/CoByteProjectFileLoader") {}

const logCoByteProjectFileLoadError = (error: CoByteProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: CoByteProjectFileLoader["Service"]["load"] = Effect.fn(
    "CoByteProjectFileLoader.load",
  )(function* (workspaceRoot) {
    const filePath = path.join(workspaceRoot, COBYTE_PROJECT_FILE_NAME);
    const raw = yield* fileSystem.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : logCoByteProjectFileLoadError(
                new CoByteProjectFileLoadError({
                  operation: "read",
                  workspaceRoot,
                  filePath,
                  cause: error,
                }),
              ).pipe(Effect.as(Option.none<string>())),
      }),
    );
    if (Option.isNone(raw)) {
      return Option.none<CoByteProjectFile>();
    }
    return yield* decodeCoByteProjectFileJson(raw.value).pipe(
      Effect.asSome,
      Effect.catchTags({
        SchemaError: (error) =>
          logCoByteProjectFileLoadError(
            new CoByteProjectFileLoadError({
              operation: "decode",
              workspaceRoot,
              filePath,
              cause: error,
            }),
          ).pipe(Effect.as(Option.none<CoByteProjectFile>())),
      }),
    );
  });

  return CoByteProjectFileLoader.of({ load });
});

export const layer = Layer.effect(CoByteProjectFileLoader, make);
