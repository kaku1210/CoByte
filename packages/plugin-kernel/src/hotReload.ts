// @effect-diagnostics nodeBuiltinImport:off -- Hot-reload controller reads and hashes plugin entry bundles on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type { CoBytePluginManifest, PluginEntryMode } from "@cobyte/plugin-sdk/manifest";
import {
  compilePluginServer,
  type EsmTlaRejectedError,
  type PluginCompileError,
} from "./compiler.ts";
import {
  HostModuleRegistry,
  loadCompiledPlugin,
  type CompiledPluginArtifact,
  type HostModuleRegistryService,
  type LoadedPluginModule,
  type PluginLoadError,
  type SingletonSplitError,
} from "./hostModules.ts";
import type { RevisionManagerService } from "./revision.ts";

export interface HotReloadPluginSource {
  readonly manifest: CoBytePluginManifest;
  readonly entryPath: string;
  readonly inlineSource?: string | undefined;
  readonly entryMode?: PluginEntryMode | undefined;
  readonly expectedSha256?: string | undefined;
  readonly onBeforeSwap?: (() => Effect.Effect<void>) | undefined;
}

export interface HotReloadErrorDiagnostic {
  readonly pluginId: string;
  readonly tag: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

export type HotReloadOutcome =
  | { readonly status: "skipped-unchanged"; readonly activeRev: number }
  | {
      readonly status: "reloaded";
      readonly previousRev: number;
      readonly activeRev: number;
      readonly prebuiltCount?: number | undefined;
      readonly compiledCount?: number | undefined;
      readonly restartRequiredPlugins?: ReadonlyArray<string> | undefined;
    }
  | {
      readonly status: "kept-previous-on-error";
      readonly activeRev: number;
      readonly error: HotReloadErrorDiagnostic;
    };

export interface HotReloadController {
  readonly reloadFromSources: (
    sources: ReadonlyArray<HotReloadPluginSource>,
    options?: {
      readonly nowMs?: number | undefined;
      readonly extraManifests?: ReadonlyArray<CoBytePluginManifest> | undefined;
      readonly force?: boolean | undefined;
    },
  ) => Effect.Effect<HotReloadOutcome>;
  readonly lastError: () => Effect.Effect<HotReloadErrorDiagnostic | undefined>;
}

function resolveEntryMode(src: HotReloadPluginSource): PluginEntryMode {
  return src.entryMode ?? src.manifest.entryMode ?? "source";
}

function readSourceText(src: HotReloadPluginSource): string {
  if (src.inlineSource !== undefined) return src.inlineSource;
  if (NodeFS.existsSync(src.entryPath)) return NodeFS.readFileSync(src.entryPath, "utf8");
  return "";
}

function computeSourceHash(body: string): string {
  return NodeCrypto.createHash("sha256").update(body, "utf8").digest("hex");
}

function computeSourcesDigest(sources: ReadonlyArray<HotReloadPluginSource>): {
  readonly combined: string;
  readonly perPlugin: ReadonlyMap<string, string>;
} {
  const hash = NodeCrypto.createHash("sha256");
  const perPlugin = new Map<string, string>();
  for (const src of [...sources].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id))) {
    const mode = resolveEntryMode(src);
    const body = readSourceText(src);
    const singleDigest = computeSourceHash(`${src.manifest.version}|${mode}|${body}`);
    perPlugin.set(src.manifest.id, singleDigest);
    hash.update(src.manifest.id);
    hash.update(singleDigest);
  }
  return { combined: hash.digest("hex"), perPlugin };
}

function toDiagnostic(
  pluginId: string,
  entryPath: string,
  err: PluginCompileError | EsmTlaRejectedError | PluginLoadError | SingletonSplitError,
): HotReloadErrorDiagnostic {
  if (err._tag === "PluginCompileError") {
    return {
      pluginId,
      tag: err._tag,
      file: err.file,
      line: err.line,
      column: err.column,
      message: err.message,
    };
  }
  if (err._tag === "EsmTlaRejectedError") {
    return {
      pluginId,
      tag: err._tag,
      file: err.dependency,
      line: 1,
      column: 1,
      message: "Top-level await is not supported in CJS plugin bundles.",
    };
  }
  if (err._tag === "SingletonSplitError") {
    return {
      pluginId,
      tag: err._tag,
      file: entryPath,
      line: 1,
      column: 1,
      message: err.detail,
    };
  }
  return {
    pluginId,
    tag: err._tag,
    file: entryPath,
    line: 1,
    column: 1,
    message: err.cause instanceof Error ? err.cause.message : String(err.cause),
  };
}

function buildPrebuiltArtifact(
  src: HotReloadPluginSource,
  rev: number,
):
  | { readonly ok: true; readonly artifact: CompiledPluginArtifact }
  | { readonly ok: false; readonly error: HotReloadErrorDiagnostic } {
  let code: string;
  if (src.inlineSource !== undefined) {
    code = src.inlineSource;
  } else {
    if (!NodeFS.existsSync(src.entryPath)) {
      return {
        ok: false,
        error: {
          pluginId: src.manifest.id,
          tag: "PrebuiltEntryMissingError",
          file: src.entryPath,
          line: 1,
          column: 1,
          message: `Prebuilt plugin entry "${src.entryPath}" does not exist.`,
        },
      };
    }
    try {
      code = NodeFS.readFileSync(src.entryPath, "utf8");
    } catch (cause) {
      return {
        ok: false,
        error: {
          pluginId: src.manifest.id,
          tag: "PrebuiltEntryReadError",
          file: src.entryPath,
          line: 1,
          column: 1,
          message: cause instanceof Error ? cause.message : String(cause),
        },
      };
    }
  }

  const contentHash = computeSourceHash(code);
  if (src.expectedSha256 && contentHash !== src.expectedSha256.trim().toLowerCase()) {
    return {
      ok: false,
      error: {
        pluginId: src.manifest.id,
        tag: "PrebuiltDigestMismatchError",
        file: src.entryPath,
        line: 1,
        column: 1,
        message: `Prebuilt entry SHA-256 mismatch: expected ${src.expectedSha256}, got ${contentHash}.`,
      },
    };
  }

  return {
    ok: true,
    artifact: {
      pluginId: src.manifest.id,
      rev,
      filename: src.entryPath,
      code,
      contentHash,
    },
  };
}

/**
 * Dual-mode hot-reload pipeline: loads verified `prebuilt` CJS bundles without esbuild, compiles
 * `source` entries with rollback on error, and honors `runtimeKind` lifecycle & revision finalizers.
 */
export const makeHotReloadController = Effect.fn("pluginKernel.makeHotReloadController")(
  function* (deps: {
    readonly hostModules: HostModuleRegistryService;
    readonly revisions: RevisionManagerService;
    readonly onBeforeSwapNative?: ((pluginId: string) => Effect.Effect<void>) | undefined;
  }) {
    const gate = yield* Semaphore.make(1);
    const lastDigestRef = yield* Ref.make<string | undefined>(undefined);
    const lastPluginDigestsRef = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
    const lastErrorRef = yield* Ref.make<HotReloadErrorDiagnostic | undefined>(undefined);

    const reloadFromSources: HotReloadController["reloadFromSources"] = (sources, options) =>
      gate.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* deps.revisions.active();
          const { combined: digest, perPlugin } = computeSourcesDigest(sources);
          const prevDigest = yield* Ref.get(lastDigestRef);
          if (!options?.force && prevDigest === digest) {
            return {
              status: "skipped-unchanged",
              activeRev: current.rev,
            } satisfies HotReloadOutcome;
          }

          const prevPluginDigests = yield* Ref.get(lastPluginDigestsRef);
          const restartRequiredPlugins: string[] = [];
          const compiledModules: Array<LoadedPluginModule> = [];
          const manifests: Array<CoBytePluginManifest> = [];
          const nextRevHint = current.rev + 1;
          let prebuiltCount = 0;
          let compiledCount = 0;

          for (const src of sources) {
            const mode = resolveEntryMode(src);
            const runtimeKind = src.manifest.runtimeKind ?? "pure-js";
            const allowScopedFs = src.manifest.permissions.storage === "isolated-sqlite";

            // Detect changes to desktop-main plugins after initial boot so callers show an honest restart banner.
            const prevPluginDigest = prevPluginDigests.get(src.manifest.id);
            const nextPluginDigest = perPlugin.get(src.manifest.id);
            if (
              runtimeKind === "desktop-main" &&
              prevPluginDigest !== undefined &&
              prevPluginDigest !== nextPluginDigest
            ) {
              restartRequiredPlugins.push(src.manifest.id);
            }

            let artifact: CompiledPluginArtifact;
            if (mode === "prebuilt") {
              const built = buildPrebuiltArtifact(src, nextRevHint);
              if (!built.ok) {
                yield* Ref.set(lastErrorRef, built.error);
                return {
                  status: "kept-previous-on-error",
                  activeRev: current.rev,
                  error: built.error,
                } satisfies HotReloadOutcome;
              }
              artifact = built.artifact;
              prebuiltCount += 1;
            } else {
              const compileExit = yield* Effect.exit(
                compilePluginServer({
                  pluginId: src.manifest.id,
                  rev: nextRevHint,
                  entryPath: src.entryPath,
                  inlineSource: src.inlineSource,
                  allowScopedFs,
                  registry: deps.hostModules,
                }),
              );
              if (Exit.isFailure(compileExit)) {
                const err = compileExit.cause.reasons[0];
                const failObj =
                  err && "_tag" in err && err._tag === "Fail"
                    ? (err.error as PluginCompileError | EsmTlaRejectedError)
                    : null;
                const diagnostic: HotReloadErrorDiagnostic = failObj
                  ? toDiagnostic(src.manifest.id, src.entryPath, failObj)
                  : {
                      pluginId: src.manifest.id,
                      tag: "UnknownCompileError",
                      file: src.entryPath,
                      line: 1,
                      column: 1,
                      message: String(compileExit.cause),
                    };
                yield* Ref.set(lastErrorRef, diagnostic);
                return {
                  status: "kept-previous-on-error",
                  activeRev: current.rev,
                  error: diagnostic,
                } satisfies HotReloadOutcome;
              }
              artifact = compileExit.value;
              compiledCount += 1;
            }

            if (runtimeKind === "child-process-native" || runtimeKind === "native-binary") {
              if (src.onBeforeSwap) {
                yield* src.onBeforeSwap();
              }
              if (deps.onBeforeSwapNative) {
                yield* deps.onBeforeSwapNative(src.manifest.id);
              }
            }

            const loadExit = yield* Effect.exit(
              loadCompiledPlugin(artifact, { allowScopedFs }).pipe(
                Effect.provideService(HostModuleRegistry, deps.hostModules),
              ),
            );
            if (Exit.isFailure(loadExit)) {
              const err = loadExit.cause.reasons[0];
              const failObj =
                err && "_tag" in err && err._tag === "Fail"
                  ? (err.error as PluginLoadError | SingletonSplitError)
                  : null;
              const diagnostic: HotReloadErrorDiagnostic = failObj
                ? toDiagnostic(src.manifest.id, src.entryPath, failObj)
                : {
                    pluginId: src.manifest.id,
                    tag: "UnknownLoadError",
                    file: src.entryPath,
                    line: 1,
                    column: 1,
                    message: String(loadExit.cause),
                  };
              yield* Ref.set(lastErrorRef, diagnostic);
              return {
                status: "kept-previous-on-error",
                activeRev: current.rev,
                error: diagnostic,
              } satisfies HotReloadOutcome;
            }

            compiledModules.push(loadExit.value);
            manifests.push(src.manifest);
          }

          // Only freeze old revision AFTER every plugin compiled/verified and passed boot probes cleanly.
          const installed = yield* deps.revisions.installRevision({
            manifests: [...(options?.extraManifests ?? []), ...manifests],
            modules: compiledModules,
            nowMs: options?.nowMs,
          });

          // Register revision-scoped finalizers for plugins exporting a `dispose()` hook.
          for (const mod of compiledModules) {
            const disposeFn = mod.exports.dispose;
            if (typeof disposeFn === "function") {
              yield* Scope.addFinalizer(
                installed.scope,
                Effect.tryPromise({
                  try: () => Promise.resolve((disposeFn as () => unknown)()),
                  catch: () => undefined,
                }).pipe(Effect.ignore),
              );
            }
          }

          yield* Ref.set(lastDigestRef, digest);
          yield* Ref.set(lastPluginDigestsRef, perPlugin);
          yield* Ref.set(lastErrorRef, undefined);
          return {
            status: "reloaded",
            previousRev: current.rev,
            activeRev: installed.rev,
            prebuiltCount,
            compiledCount,
            ...(restartRequiredPlugins.length > 0 ? { restartRequiredPlugins } : {}),
          } satisfies HotReloadOutcome;
        }),
      );

    return {
      reloadFromSources,
      lastError: () => Ref.get(lastErrorRef),
    } satisfies HotReloadController;
  },
);
