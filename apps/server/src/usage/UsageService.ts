import { threadUsageScope } from "@cobyte/shared/threadUsage";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { PricedUsage } from "./usagePricing.ts";
import {
  type ProviderInstanceConfig,
  ProviderInstanceId,
  type RunId,
  type ThreadId,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@cobyte/contracts";
import * as HostProcess from "@cobyte/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "@cobyte/shared/atomicWrite";
import { formatMalformedUsageWarning } from "@cobyte/shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { AnyProviderDriver } from "@cobyte/provider-core/server/driver";
import { ProviderDriverRegistry } from "../provider/ProviderDriverRegistry.ts";
import type { ProviderDriver } from "@cobyte/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@cobyte/provider-core/server/instanceEnvironment";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
} from "@cobyte/provider-core/server/usage";
import {
  canonicalModelFilter,
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
} from "./usageAggregation.ts";
import {
  DEFAULT_MODEL_PRICES,
  DEFAULT_PRICE_REVISION,
  withDefaultPrices,
} from "./usageDefaultPrices.ts";
import * as UsageEstimateStore from "./UsageEstimateStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  subscriptionEstimateSources,
  type SubscriptionUsageSource,
} from "./subscriptionEstimateSources.ts";
import type { EstimateEvent } from "./usageEstimate.ts";
import {
  codexEstimateFormat,
  hasCodexEstimateCapture,
  takeCodexEstimateCapture,
} from "./codexEstimateTranscript.ts";
import {
  createOverrideRateTable,
  isUnlistedModel,
  parseRateTable,
  ratesAt,
  type RateTable,
} from "./usagePricing.ts";
import {
  DESKTOP_HOST_SCOPE_ENV,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  pruneScanCache,
  SCAN_CACHE_FILE_NAME,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import {
  buildEnvironmentBillingPeriodActuals,
  buildFamilyTaskAccounting,
  collectFamilySessionInfo,
  type FamilyThreadAccountingRecords,
} from "./taskAccounting.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

const TRANSCRIPT_READ_CONCURRENCY = 4;

function indexUsageDrivers<R>(drivers: ReadonlyArray<AnyProviderDriver<unknown, R>>) {
  const transcriptReaders = drivers.flatMap((driver) =>
    driver.usage?.kind === "transcripts"
      ? [
          {
            driver,
            reader: {
              ...driver.usage,
              format:
                driver.usage.provider === "codex"
                  ? (codexEstimateFormat as TranscriptUsageFormat<unknown>)
                  : driver.usage.format,
            },
          },
        ]
      : [],
  );

  const scanReaders = drivers.flatMap((driver) =>
    driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
  );

  const providerRateModels = new Map(
    drivers.flatMap(({ usage }) =>
      usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
    ),
  );

  const transcriptFormats = new Map(
    transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
  );

  const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
    transcriptReaders.flatMap(({ reader }) =>
      reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
    ),
  );

  return {
    transcriptReaders,
    scanReaders,
    transcriptFormats,
    providerRateModels,
    sharedSessionProviders,
  };
}

interface TranscriptSource {
  readonly instanceIds: string[];
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));
const encodePricingOverrides = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  sharedSessionProviders: ReadonlySet<UsageProviderKind>,
  files: readonly { readonly records: readonly UsageRecord[] }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

const PriceSnapshot = Schema.Struct({
  price: Schema.Struct({
    costUsd: Schema.Number,
    costSource: Schema.Literals(["providerReported", "modelPriced", "unpriced"]),
    categoryCostUsd: Schema.NullOr(
      Schema.Struct({
        input: Schema.Number,
        cacheRead: Schema.Number,
        cacheWrite: Schema.Number,
        output: Schema.Number,
      }),
    ),
    speedPremiumUsd: Schema.Number,
  }),
  capturedAt: Schema.String,
  source: Schema.String,
});
const encodePriceSnapshots = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, PriceSnapshot)),
);
const decodePriceSnapshots = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, PriceSnapshot)),
);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("cobyte/usage/UsageService") {}

export const make = Effect.fn("UsageService.make")(function* <R>(
  getDrivers: Effect.Effect<ReadonlyArray<AnyProviderDriver<unknown, R>>>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const crypto = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });
  const priceSnapshotsPath = path.join(config.stateDir, "thread-usage-prices.json");
  const savedPrices = yield* fileSystem.readFileString(priceSnapshotsPath).pipe(
    Effect.flatMap(decodePriceSnapshots),
    Effect.orElseSucceed(() => ({})),
  );
  const priceSnapshots = new Map<string, typeof PriceSnapshot.Type>(Object.entries(savedPrices));
  let pricesDirty = false;
  const hostname = yield* HostProcess.Hostname;
  const estimateStore = yield* UsageEstimateStore.UsageEstimateStore;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const readerContext = yield* Effect.context<R>();

  const fileCache: ScanCache = new Map();
  // Reads from concurrent windows can still hold the original record after it is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  let cacheDirty = false;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["COBYTE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = withDefaultPrices(new Map());
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  let savedEstimatePricingKey: string | null = null;
  const ratesLock = yield* Semaphore.make(1);

  const pricing = (nowMs: number): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
    defaults: DEFAULT_MODEL_PRICES.map(({ model, source, rate }) => {
      const current = ratesAt(rate, "standard", undefined, nowMs);
      return {
        model,
        source,
        input: current.inputCostPerToken * 1_000_000,
        output: current.outputCostPerToken * 1_000_000,
        cacheRead: current.cacheReadCostPerToken * 1_000_000,
        cacheWrite: current.cacheCreationCostPerToken * 1_000_000,
        ...(rate.introductory
          ? { changesAt: DateTime.formatIso(DateTime.makeUnsafe(rate.introductory.untilMs)) }
          : {}),
        ...(rate.quotaFree
          ? { quotaFreeUntil: DateTime.formatIso(DateTime.makeUnsafe(rate.quotaFree.untilMs)) }
          : {}),
      };
    }),
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        if (parsed.size === 0) return;
        rates = withDefaultPrices(parsed);
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    yield* loadSavedRates;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    rates = withDefaultPrices(fetched.parsed);
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.ignoreCause,
    );
  });

  const ensureRates = (force: boolean) => ratesLock.withPermit(loadRates(force));

  // Rates are kept for RATES_TTL_MS, so a model released after the table was fetched would stay unpriced
  // that long. A scan that meets a model the table does not list refetches early: once per model against
  // a fresh table, with loadRates keeping RATES_REFRESH_FLOOR_MS between attempts.
  const checkedUnlistedModels = new Set<string>();
  const refreshForUnlistedModels = Effect.fn("UsageService.refreshForUnlistedModels")(function* (
    models: ReadonlySet<string>,
  ) {
    const unlisted = [...models].filter(
      (model) => !checkedUnlistedModels.has(model) && isUnlistedModel(rates, model),
    );
    if (unlisted.length === 0) return;
    yield* ensureRates(true);
    const now = yield* Clock.currentTimeMillis;
    // A failed fetch leaves the models unchecked, so a later scan tries again.
    if (ratesFetchedAtMs === null || now - ratesFetchedAtMs >= RATES_REFRESH_FLOOR_MS) return;
    for (const model of unlisted) checkedUnlistedModels.add(model);
  });

  const refreshRates = ensureRates(true).pipe(
    Effect.andThen(Clock.currentTimeMillis),
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
  ) {
    const entries: Array<
      readonly [ProviderInstanceId, Pick<ProviderInstanceConfig, "config" | "environment">, boolean]
    > = Object.entries(settings.providerInstances)
      .filter(([, instance]) => instance.driver === driver.driverKind)
      .map(([id, instance]) => [ProviderInstanceId.make(id), instance, true] as const);
    // History in the driver's default home stays counted after every instance moves elsewhere; readers dedupe shared directories.
    entries.push([ProviderInstanceId.make(driver.driverKind), {}, false]);
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* ([instanceId, instance, configured]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId,
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured,
        };
        return instanceConfig;
      }),
    );
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    transcriptReaders: ReturnType<typeof indexUsageDrivers<R>>["transcriptReaders"],
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    for (const { driver, reader } of transcriptReaders) {
      const { provider, format } = reader;
      const directories = yield* Effect.forEach(
        yield* usageInstances(driver, settings),
        (instance) =>
          reader
            .directories(instance, { awaitRefresh })
            .pipe(
              Effect.map((dirs) =>
                dirs.map((dir) => ({ ...dir, instanceId: instance.instanceId })),
              ),
            ),
      );
      for (const { dir: directory, fileName, refreshing, instanceId } of directories.flat()) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({
            provider,
            dir: directory,
            volumeId: "",
            files: [],
            refreshing,
            instanceIds: [instanceId],
          });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const dir = yield* fileSystem
          .realPath(directory)
          .pipe(Effect.orElseSucceed(() => previous?.dir ?? directory));
        const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const hasRetainedHistory = fileCache
          .entries()
          .some(
            ([filePath, entry]) =>
              entry.provider === provider &&
              entry.mtimeMs >= retentionCutoffMs &&
              (entry.records.length + entry.tailRecords.length > 0 ||
                entry.malformedRecords.length > 0) &&
              isWithinDirectory(filePath, dir),
          );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        if (previous?.dir !== dir || previous.volumeId !== volumeId) {
          sourceCache.set(sourceKey, { dir, volumeId });
          cacheDirty = true;
        }
        const key = `${provider}\0${dir}`;
        if (seen.has(key)) {
          dirs
            .find((entry) => entry.provider === provider && entry.dir === dir)
            ?.instanceIds.push(instanceId);
          continue;
        }
        seen.add(key);
        const sourceId = yield* physicalSourceId(dir);
        dirs.push({
          instanceIds: [instanceId],
          provider,
          format,
          dir,
          volumeId,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending };
  });

  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => decodeScanCacheFile(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      let document = yield* readDocument(scanCachePath);
      const current = document !== null;
      for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
        if (document !== null) break;
        document = yield* readDocument(path.join(config.stateDir, fileName));
        cacheDirty = document !== null;
      }
      if (document === null) return;
      const decoded = decodeScanCache(
        document,
        indexUsageDrivers(yield* getDrivers).transcriptFormats,
      );
      for (const [path, entry] of decoded) fileCache.set(path, entry);
      const saved = (document as { readonly files?: unknown }).files;
      const complete =
        typeof saved === "object" && saved !== null && Object.keys(saved).length === decoded.size;
      const sources = decodeCachedSources(document);
      if (Option.isSome(sources)) {
        for (const [key, source] of Object.entries(sources.value.sources))
          sourceCache.set(key, source);
        // Coverage describes the saved files, so it needs every one, in this version's format.
        if (current && complete && fileCache.size > 0) {
          for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
            coveredSince.set(key, since);
        }
      }
    }),
  );

  const writeScanCache = makeScanCacheWriter();
  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);

  // The saved cache supersedes older versions. Temp folders an aborted write left behind are
  // removed once idle for an hour, so a write in progress from another server survives.
  let supersededFilesRemoved = false;
  const removeSupersededCacheFiles = Effect.gen(function* () {
    for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
      yield* fileSystem.remove(path.join(config.stateDir, fileName)).pipe(Effect.ignore);
    }
    const tempPrefixes = [SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES].map(
      (fileName) => `${fileName}.`,
    );
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before encoding to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    if (pricesDirty) {
      pricesDirty = false;
      yield* encodePriceSnapshots(Object.fromEntries(priceSnapshots)).pipe(
        Effect.flatMap((contents) => writeCacheFile(priceSnapshotsPath, contents)),
        Effect.catchCause(() =>
          Effect.sync(() => {
            pricesDirty = true;
          }),
        ),
      );
    }
    if (cacheDirty) {
      cacheDirty = false;
      yield* Effect.sync(() =>
        writeScanCache(fileCache, {
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        }),
      ).pipe(
        Effect.flatMap((contents) => writeCacheFile(scanCachePath, contents)),
        Effect.andThen(
          Effect.suspend(() => {
            if (supersededFilesRemoved) return Effect.void;
            supersededFilesRemoved = true;
            return removeSupersededCacheFiles;
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            cacheDirty = true;
          }),
        ),
      );
    }
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const schedulePersist = Effect.forkDetach(persistCaches).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );
  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...pendingPersists])).pipe(
    Effect.asVoid,
  );
  yield* Effect.addFinalizer(() => awaitPersisted);

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly estimateEvents?: readonly EstimateEvent[];
    readonly estimateInvalidRecords?: number;
    readonly failed?: true;
    readonly update?: { readonly entry: CachedFile; readonly replaces: CachedFile | undefined };
  }> {
    const cached = fileCache.get(filePath);
    const capturedInDatabase =
      provider !== "codex" ||
      (cached !== undefined && hasCodexEstimateCapture(cached.position, estimateStore.databaseId));
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider &&
      capturedInDatabase
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined &&
      cached.provider === provider &&
      size > cached.size &&
      capturedInDatabase
        ? cached.position
        : undefined;

    const parsed = yield* Effect.promise(() => readTranscriptRecords(filePath, format, resumeFrom));
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return {
        records: cached?.provider === provider ? [...cached.records, ...cached.tailRecords] : [],
        malformedRecords: cached?.provider === provider ? cached.malformedRecords : [],
        failed: true,
      };

    const identity = (record: UsageRecord) =>
      encodeUsageRecordKey([
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        record.rateModel,
        record.totals,
        record.reportedCostUsd,
        record.dedupeKey,
      ]);
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (parsed.resumed && cached !== undefined && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const base = parsed.resumed && cached !== undefined ? cached.records : [];
    const records = dedupeWithinFile([...base, ...parsed.records]);
    const tailRecords = parsed.tailRecords;
    const capture =
      provider === "codex"
        ? takeCodexEstimateCapture(parsed.position, estimateStore.databaseId)
        : undefined;

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      ...(capture === undefined
        ? {}
        : { estimateEvents: capture.events, estimateInvalidRecords: capture.invalidRecords }),
      update: {
        entry: {
          size,
          mtimeMs,
          provider,
          records,
          tailRecords,
          malformedRecords: parsed.malformedRecords,
          position: capture?.position ?? parsed.position,
        },
        replaces: cached,
      },
    };
  });

  interface ScannedDir {
    readonly instanceIds: readonly string[];
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files:
      | readonly {
          readonly path: string;
          readonly records: readonly UsageRecord[];
          readonly malformedRecords: readonly number[];
        }[]
      | null;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
  }

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    fromMemory: boolean,
  ) {
    const { provider, format, dir, volumeId, physicalSourceId, fileName } = source;
    const identity = {
      instanceIds: source.instanceIds,
      provider,
      dir,
      volumeId,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    const exists = yield* fileSystem
      .exists(dir)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!exists) {
      cover(source, windowStartMs);
      return { ...identity, files: null } satisfies ScannedDir;
    }
    // scanSummary aggregates the saved files, as it does for a deleted directory.
    if (fromMemory) return { ...identity, files: [] } satisfies ScannedDir;
    const { files, walked, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(dir, windowStartMs, fileName === undefined ? undefined : { fileName }),
    );
    const read = yield* Effect.forEach(
      files,
      (file) =>
        readFileRecords(file.path, file.size, file.mtimeMs, provider, format).pipe(
          Effect.map((result) => ({ path: file.path, ...result })),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const estimateEvents = read.flatMap((file) => file.estimateEvents ?? []);
    const estimateInvalidRecords = read.reduce(
      (sum, file) => sum + (file.estimateInvalidRecords ?? 0),
      0,
    );
    if (estimateInvalidRecords > 0) {
      yield* Effect.logWarning("Some Codex records could not be used for quota estimates.", {
        invalidRecords: estimateInvalidRecords,
      });
    }
    if (estimateEvents.length > 0) {
      // Commit before advancing any scan checkpoint; a crash or retry replays idempotently.
      yield* estimateStore
        .ingest({
          source: {
            id: encodeUsageRecordKey(["codex", hostId, dir, volumeId]),
            deviceId: hostId,
            accountId: null,
            coverage: "selected_sessions",
          },
          events: estimateEvents,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "Could not persist local usage estimate observations.",
                cause,
              }),
          ),
        );
    }
    const parsedFiles = read.map(({ path, records, malformedRecords, update }) => {
      if (update === undefined) return { path, records, malformedRecords };
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(path);
      if (
        current === update.replaces ||
        current === undefined ||
        isLaterRead(update.entry, current)
      ) {
        fileCache.set(path, {
          ...update.entry,
          records: correctedBatch(update.entry.records),
          tailRecords: correctedBatch(update.entry.tailRecords),
        });
        cacheDirty = true;
      }
      return { path, records, malformedRecords };
    });
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && fileCache.delete(originalPath)) cacheDirty = true;
    }
    const unread = failedPaths + read.filter((file) => file.failed).length;
    if (unread === 0) cover(source, windowStartMs);
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": read.filter((file) => file.update !== undefined).length,
    });
    return {
      ...identity,
      files: parsedFiles,
      walked,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    scanReaders: ReturnType<typeof indexUsageDrivers<R>>["scanReaders"],
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    fromMemory: boolean,
    scopedProviders?: ReadonlySet<string>,
  ) {
    const activeDirs =
      scopedProviders === undefined
        ? dirs
        : dirs.filter((dir) => scopedProviders.has(dir.provider));
    const activePending =
      scopedProviders === undefined
        ? pending
        : pending.filter((dir) => scopedProviders.has(dir.provider));
    const activeScanReaders =
      scopedProviders === undefined
        ? scanReaders
        : scanReaders.filter(({ reader }) => scopedProviders.has(reader.provider));
    const scans = Effect.forEach(
      activeScanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            Effect.forEach(
              instances,
              (instance) =>
                reader
                  .scan({
                    instances: [instance],
                    settings,
                    windowStartMs,
                    retentionCutoffMs,
                    awaitRefresh,
                  })
                  .pipe(
                    Effect.map((sources) =>
                      sources.map((source) => ({ ...source, instanceIds: [instance.instanceId] })),
                    ),
                  ),
              { concurrency: "unbounded" },
            ).pipe(Effect.map((groups) => groups.flat())),
          ),
          Effect.flatMap((sources) =>
            Effect.forEach(sources, ({ volumeId, ...source }) =>
              Effect.map(
                // A reader's own volumeId names a remote account, not a local directory.
                volumeId === undefined
                  ? Effect.all([
                      Effect.promise(() => readDirectoryVolumeId(source.dir)),
                      physicalSourceId(source.dir),
                    ])
                  : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
                ([resolved, sourceId]): ScannedDir => ({
                  ...source,
                  files: source.files?.map((file) => ({ ...file, malformedRecords: [] })) ?? null,
                  provider: reader.provider,
                  volumeId: resolved,
                  ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
                }),
              ),
            ),
          ),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    // Scan independent sources together, directories sequentially to bound open files; keep order, since the first copy decides a duplicate's bucket.
    const [transcripts, scanDirs] = yield* Effect.all(
      [
        Effect.forEach(activeDirs, (dir) => scanTranscriptDir(dir, windowStartMs, fromMemory)),
        scans,
      ],
      { concurrency: "unbounded" },
    );
    const scanned = new Map<string, ScannedDir>();
    for (const source of [...transcripts, ...activePending, ...scanDirs.flat()]) {
      const key = encodeUsageRecordKey([source.provider, source.dir, source.volumeId]);
      const previous = scanned.get(key);
      scanned.set(
        key,
        previous
          ? {
              ...previous,
              instanceIds: [...new Set([...previous.instanceIds, ...source.instanceIds])],
            }
          : source,
      );
    }
    return [...scanned.values()];
  });

  interface TaskAccountingScanContext {
    readonly rootThreadId: ThreadId;
    readonly familyThreads: ReadonlyArray<FamilyThreadAccountingRecords>;
    readonly familySessionKeys: ReadonlySet<string>;
    readonly familyProviders: ReadonlySet<string>;
    readonly filterTaskId?: string | undefined;
    readonly filterRunId?: RunId | null | undefined;
    readonly partialCoverageReasons?: ReadonlyArray<string> | undefined;
  }

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
    taskAccountingContext?: TaskAccountingScanContext,
  ) {
    const {
      transcriptReaders,
      scanReaders,
      transcriptFormats,
      providerRateModels,
      sharedSessionProviders,
    } = indexUsageDrivers(yield* getDrivers);
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    if (
      input.sessionScopes !== undefined &&
      input.sessionScopes.length === 0 &&
      (taskAccountingContext === undefined || taskAccountingContext.familySessionKeys.size === 0)
    ) {
      const readAt = yield* DateTime.now;
      const finishedAtMs = yield* Clock.currentTimeMillis;
      const providersForEmpty =
        taskAccountingContext !== undefined ? yield* providerRegistry.getProviders : [];
      const taskAccounting =
        taskAccountingContext !== undefined
          ? buildFamilyTaskAccounting({
              rootThreadId: taskAccountingContext.rootThreadId,
              familyThreads: taskAccountingContext.familyThreads,
              transcriptRecords: [],
              settings,
              providers: providersForEmpty,
              rateTable: rates,
              priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
              modelAliases: resolveModelAliases(settings.usageModelAliases),
              providerRateModel: (provider, model) => providerRateModels.get(provider)?.(model),
              nowMs: finishedAtMs,
              ...(taskAccountingContext.filterTaskId === undefined
                ? {}
                : { filterTaskId: taskAccountingContext.filterTaskId }),
              ...(taskAccountingContext.filterRunId === undefined
                ? {}
                : { filterRunId: taskAccountingContext.filterRunId }),
              ...(taskAccountingContext.partialCoverageReasons === undefined
                ? {}
                : { partialCoverageReasons: taskAccountingContext.partialCoverageReasons }),
            })
          : undefined;
      return {
        summary: {
          contractVersion: USAGE_CONTRACT_VERSION,
          readAt: DateTime.formatIso(readAt),
          timeZone: input.timeZone,
          sinceDay: input.sinceDay,
          untilDay: input.untilDay,
          buckets: [],
          sources: [],
          pricing: pricing(startedAtMs),
          subscriptionEstimates: [],
          scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
          ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
          sessionScopes: input.sessionScopes,
          ...(input.apiEquivalent === undefined ? {} : { apiEquivalent: input.apiEquivalent }),
          ...(taskAccounting === undefined ? {} : { taskAccounting }),
        } satisfies UsageSummary,
        fromMemory: false,
      };
    }
    const scopedProviders =
      input.sessionScopes === undefined
        ? undefined
        : new Set([
            ...input.sessionScopes.map((scope) => scope.provider),
            ...(taskAccountingContext?.familyProviders ?? []),
          ]);
    const providers = yield* providerRegistry.getProviders;
    yield* ensureScanCacheLoaded;

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }
    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);

    const inWindow = usageTimestampFilter({ ...input, ...hourlyWindow });
    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;

    const scanWindowStartMs = Math.min(
      windowStartMs,
      startedAtMs - 7 * 86400000,
      ...providers.flatMap(
        (provider) =>
          provider.usageLimits?.windows.flatMap((window) =>
            window.startsAt ? [Date.parse(window.startsAt)] : [],
          ) ?? [],
      ),
    );
    const awaitRefresh = input.awaitRefresh === true;
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(
        transcriptReaders,
        settings,
        retentionCutoffMs,
        awaitRefresh,
      ).pipe(Effect.provideContext(readerContext));
      const relevantDirs =
        scopedProviders === undefined
          ? resolved.dirs
          : resolved.dirs.filter((dir) => scopedProviders.has(dir.provider));
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so two providers reading one directory keep only one parse.
      const fromMemory =
        provisional &&
        relevantDirs.length > 0 &&
        new Set(relevantDirs.map((source) => source.dir)).size === relevantDirs.length &&
        relevantDirs.every(
          (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= scanWindowStartMs,
        );
      const [, scanned] = yield* Effect.all(
        [
          fromMemory ? loadSavedRates : provisional ? ensureRates(false) : Effect.void,
          collectDirs(
            scanReaders,
            resolved,
            scanWindowStartMs,
            settings,
            retentionCutoffMs,
            awaitRefresh,
            fromMemory,
            scopedProviders,
          ),
        ],
        { concurrency: 2 },
      );
      return { scannedDirs: scanned, fromMemory };
    });
    const [{ scannedDirs, fromMemory }] = yield* Effect.all(
      [collect, provisional ? Effect.void : ensureRates(false)],
      { concurrency: 2 },
    );
    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    const retainedSinceMs = Math.max(scanWindowStartMs, retentionCutoffMs);
    // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
    const withinDir = (dir: string) => {
      const foldersWithin = new Map<string, boolean>();
      return (filePath: string) => {
        const folder = path.dirname(filePath);
        let within = foldersWithin.get(folder);
        if (within === undefined) {
          within = isWithinDirectory(folder, dir);
          foldersWithin.set(folder, within);
        }
        return within;
      };
    };
    const filesByDir = scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles = [...(files ?? [])];
      const livePaths = new Set(retainedFiles.map((file) => file.path));
      const isRetained = withinDir(dir);
      for (const [filePath, entry] of fileCache) {
        if (
          entry.provider !== provider ||
          entry.mtimeMs < retainedSinceMs ||
          livePaths.has(filePath) ||
          !isRetained(filePath)
        )
          continue;
        retainedFiles.push({
          path: filePath,
          records:
            entry.tailRecords.length === 0
              ? entry.records
              : [...entry.records, ...entry.tailRecords],
          malformedRecords: entry.malformedRecords,
        });
      }
      return retainedFiles.flatMap((file) => {
        // A keyed copy outside the window still claims its key, so a later copy is not counted.
        const records = file.records.filter(
          (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
        );
        const malformedRecords = file.malformedRecords.filter(inWindow);
        return records.length === 0 && malformedRecords.length === 0
          ? []
          : [{ ...file, records, malformedRecords }];
      });
    });
    // Usage two transcripts share counts in the first one, so saved files take the order an exact
    // scan reads them in: walked files in walk order, then the directory's deleted files.
    for (const { provider, dir, walked } of fromMemory ? [] : scannedDirs) {
      if (walked === undefined) continue;
      const within = withinDir(dir);
      const saved = [...fileCache.keys()];
      const members = new Set(
        saved.filter(
          (filePath) => fileCache.get(filePath)!.provider === provider && within(filePath),
        ),
      );
      if (members.size < 2) continue;
      const listed = new Set(walked);
      const target = [
        ...walked.filter((filePath) => members.has(filePath)),
        ...saved.filter((filePath) => members.has(filePath) && !listed.has(filePath)),
      ];
      let next = 0;
      const ordered = saved.map((filePath) => (members.has(filePath) ? target[next++]! : filePath));
      if (ordered.every((filePath, index) => filePath === saved[index])) continue;
      const entries = new Map(fileCache);
      fileCache.clear();
      for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
      cacheDirty = true;
    }

    // The models priced below, as UsageAggregator resolves them: an alias replaces rateModel.
    const rateModels = new Set<string>();
    for (const files of filesByDir) {
      for (const file of files) {
        for (const record of file.records) {
          const alias = modelAliases.get(record.model);
          const model = alias ?? record.model;
          if (priceOverrides.has(model.trim())) continue;
          rateModels.add(alias === undefined ? (record.rateModel ?? model) : model);
        }
      }
    }
    // A saved answer prices with saved rates and the full scan after it refetches.
    if (!fromMemory) yield* refreshForUnlistedModels(rateModels);

    const summaryPricing = pricing(startedAtMs);
    const summaryRates = rates;
    const summaryRatesFetchedAtMs = ratesFetchedAtMs;
    const includeSubscriptionEstimates = input.sessionScopes === undefined;
    let estimatePricingId: string | null = null;
    if (includeSubscriptionEstimates && summaryRates.size > 0) {
      const overridesJson = yield* encodePricingOverrides(
        Object.fromEntries([...priceOverrides].sort(([a], [b]) => a.localeCompare(b))),
      ).pipe(Effect.orDie);
      const estimatePricingKey = `${summaryRatesFetchedAtMs ?? "builtin"}:${DEFAULT_PRICE_REVISION}:${overridesJson}`;
      const hash = yield* crypto.digest(
        Digest.sha256,
        new TextEncoder().encode(estimatePricingKey),
      );
      estimatePricingId = `model-rates:${Hex.encode(hash)}`;
      if (savedEstimatePricingKey !== estimatePricingKey)
        yield* estimateStore
          .savePricing({
            id: estimatePricingId,
            description:
              "API rates with dated official defaults, self-serve quota exemptions and explicit custom prices",
            rates: Object.fromEntries(summaryRates),
            overrides: Object.fromEntries(priceOverrides),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new UsageReadError({
                  reason: "scanFailed",
                  detail: "Could not persist usage estimate prices.",
                  cause,
                }),
            ),
          );
      savedEstimatePricingKey = estimatePricingKey;
    }

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates: summaryRates,
      priceOverrides,
      modelAliases: input.sessionScopes === undefined ? modelAliases : new Map(),
      rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
      ...(input.apiEquivalent && input.sessionScopes !== undefined
        ? {
            priceSnapshot: (record: UsageRecord, price: PricedUsage) => {
              const key = encodeUsageRecordKey([
                record.provider,
                record.sessionId,
                record.timestampMs,
                record.model,
                record.speed,
                record.totals,
              ]);
              const saved = priceSnapshots.get(key);
              if (saved) return saved.price;
              if (price.costSource !== "unpriced") {
                priceSnapshots.set(key, {
                  price,
                  capturedAt: summaryPricing.fetchedAt ?? "unknown",
                  source: summaryPricing.source,
                });
                pricesDirty = true;
              }
              return price;
            },
          }
        : {}),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      ...(input.sessionScopes === undefined ? {} : { sessionScopes: input.sessionScopes }),
      ...(input.apiEquivalent === undefined ? {} : { apiEquivalent: input.apiEquivalent }),
    });

    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        resolvedAny = true;
      }
    }
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        fileCache.set(filePath, { ...entry, records, tailRecords });
        cacheDirty = true;
      }
    }
    const crossFileSessions = sharedSessions(sharedSessionProviders, filesByDir.flat());
    const subscriptionSources: SubscriptionUsageSource[] = [];
    const familyTranscriptRecords: UsageRecord[] = [];
    const environmentActualChargeRecords: UsageRecord[] = [];
    const collectEnvironmentActuals =
      taskAccountingContext === undefined &&
      input.threadId === undefined &&
      (Object.keys(settings.usageBillingPlans).length > 0 || input.includeTaskAccounting === true);

    for (const [
      index,
      {
        provider,
        dir,
        volumeId,
        physicalSourceId,
        files,
        status,
        message,
        refreshing,
        hostId: sourceHostId,
      },
    ] of scannedDirs.entries()) {
      let scannedFiles = 0;
      let skippedFiles = 0;
      let malformedRecords = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      const estimateRecords: UsageRecord[] = [];
      let counted = false;

      for (const file of filesByDir[index] ?? []) {
        malformedRecords += file.malformedRecords.length;
        if (file.records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of file.records) {
          const record = correctedRecord(rawRecord);
          let usageRecord = record;
          if (
            sharedSessionProviders.has(record.provider) &&
            crossFileSessions.has(record.sessionId)
          ) {
            // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
            const key = encodeUsageRecordKey([
              record.provider,
              record.sessionId,
              record.timestampMs,
              record.model,
              record.totals,
            ]);
            const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
            eventOccurrences.set(key, occurrence);
            usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
          }
          const recordCounted = aggregator.add(usageRecord, dir);
          if (recordCounted) {
            counted = true;
            if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
          }
          if (
            taskAccountingContext !== undefined &&
            usageRecord.sessionId.length > 0 &&
            taskAccountingContext.familySessionKeys.has(
              `${usageRecord.provider}\0${usageRecord.sessionId}`,
            )
          ) {
            familyTranscriptRecords.push(usageRecord);
          }
          if (collectEnvironmentActuals && recordCounted) {
            environmentActualChargeRecords.push(usageRecord);
          }
          if (includeSubscriptionEstimates) {
            estimateRecords.push(usageRecord);
          }
        }
      }

      const sourceMessage =
        message ?? (files === null ? "No transcript directory on this environment." : null);
      if (includeSubscriptionEstimates) {
        subscriptionSources.push({
          provider,
          dir,
          volumeId,
          ...(sourceHostId ? { hostId: sourceHostId } : {}),
          instanceIds: scannedDirs[index]!.instanceIds,
          records: estimateRecords,
          missing:
            files === null &&
            estimateRecords.length === 0 &&
            (status === undefined || status === "missing"),
          incomplete:
            files === null ||
            malformedRecords > 0 ||
            status === "partial" ||
            status === "failed" ||
            refreshing === true,
        });
      }
      sources.push({
        fingerprint: {
          hostId: sourceHostId ?? hostId,
          provider,
          resolvedHomePath: dir,
          volumeId,
          ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
        },
        status:
          files === null && scannedFiles === 0
            ? "missing"
            : malformedRecords > 0
              ? status === undefined || status === "ok"
                ? "partial"
                : status
              : (status ?? "ok"),
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer misses what changed since its scan, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(refreshing || (fromMemory && counted && transcriptFormats.has(provider))
          ? { refreshing: true }
          : {}),
      });
    }

    yield* settingsService
      .withSettingsSnapshot((currentSettings) =>
        Effect.sync(() => {
          if (settings.usageHistoryRetentionDays === currentSettings.usageHistoryRetentionDays) {
            const pruned = pruneScanCache(fileCache, retentionCutoffMs);
            if (pruned > 0) {
              cacheDirty = true;
              // Pruned files are no longer saved, so nothing before the cutoff stays covered.
              for (const [key, since] of coveredSince) {
                if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
              }
            }
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read settings before pruning the usage cache", { cause }),
        ),
      );

    const aggregated = aggregator.finish();
    let subscriptionEstimates: UsageSummary["subscriptionEstimates"] = [];
    if (includeSubscriptionEstimates) {
      const subscriptionBatches = subscriptionEstimateSources(
        providers,
        subscriptionSources,
        hostId,
      );
      for (const batch of subscriptionBatches) {
        yield* estimateStore.ingest({ source: batch.source, events: batch.events }).pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "Could not persist subscription usage observations.",
                cause,
              }),
          ),
        );
      }
      subscriptionEstimates = yield* estimateStore
        .readSeries({
          sources: [
            ...scannedDirs
              .filter((source) => source.provider === "codex")
              .map((source) => ({
                id: encodeUsageRecordKey(["codex", hostId, source.dir, source.volumeId]),
                path: source.dir,
              })),
            ...subscriptionBatches.map((batch) => ({
              id: batch.source.id,
              path: batch.path,
              blockers: batch.blockers,
            })),
          ],
          pricingId: estimatePricingId,
          nowMs: yield* Clock.currentTimeMillis,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "Could not read local subscription estimates.",
                cause,
              }),
          ),
        );
    }
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;

    const taskAccounting =
      taskAccountingContext !== undefined
        ? buildFamilyTaskAccounting({
            rootThreadId: taskAccountingContext.rootThreadId,
            familyThreads: taskAccountingContext.familyThreads,
            transcriptRecords: familyTranscriptRecords,
            settings,
            providers,
            rateTable: summaryRates,
            priceOverrides,
            modelAliases,
            providerRateModel: (provider, model) => providerRateModels.get(provider)?.(model),
            nowMs: finishedAtMs,
            ...(taskAccountingContext.filterTaskId === undefined
              ? {}
              : { filterTaskId: taskAccountingContext.filterTaskId }),
            ...(taskAccountingContext.filterRunId === undefined
              ? {}
              : { filterRunId: taskAccountingContext.filterRunId }),
            ...(taskAccountingContext.partialCoverageReasons === undefined
              ? {}
              : { partialCoverageReasons: taskAccountingContext.partialCoverageReasons }),
          })
        : input.threadId === undefined &&
            (Object.keys(settings.usageBillingPlans).length > 0 ||
              input.includeTaskAccounting === true)
          ? buildEnvironmentBillingPeriodActuals({
              billingPlans: Object.values(settings.usageBillingPlans),
              buckets: aggregated.buckets,
              actualChargeRecords: environmentActualChargeRecords,
              settings,
              providers,
            })
          : undefined;

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: summaryPricing,
      subscriptionEstimates,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      ...(input.sessionScopes === undefined ? {} : { sessionScopes: input.sessionScopes }),
      ...(input.apiEquivalent === undefined ? {} : { apiEquivalent: input.apiEquivalent }),
      ...(taskAccounting === undefined ? {} : { taskAccounting }),
    } satisfies UsageSummary;
    return { summary, fromMemory };
  });

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
    taskAccountingContext?: TaskAccountingScanContext,
  ) {
    const { summary, fromMemory } = yield* scanSummary(
      input,
      settings,
      provisional,
      taskAccountingContext,
    );
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false, taskAccountingContext)).summary
      : summary;
  });

  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      settings,
      input.awaitRefresh === true,
      provisional,
      input.modelFilter ?? null,
      input.sessionScopes ?? null,
      input.apiEquivalent ?? false,
      input.threadId ?? null,
      input.runId ?? null,
      input.coordinatorTaskId ?? null,
      input.includeTaskAccounting ?? null,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (request: UsageSummaryInput) {
    let requested = request;
    let threadUsage: UsageSummary["threadUsage"];
    let taskAccountingContext: TaskAccountingScanContext | undefined;
    if (request.threadId !== undefined) {
      const threadId = request.threadId;
      const records = yield* projections
        .getThreadRecords(threadId, [
          "runs",
          "attempts",
          "providerThreads",
          "providerTurns",
          "subagents",
          "nodes",
          "runtimeRequests",
          "messages",
        ])
        .pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "Could not read thread usage records.",
                cause,
              }),
          ),
        );
      const { thread } = records;
      const now = yield* Clock.currentTimeMillis;
      const stats = threadUsageScope(records, request.runId ?? null, now);
      threadUsage = {
        threadId,
        runId: request.runId ?? null,
        asOf: now,
        tokens: stats.tokens,
        hasUsage: stats.hasUsage,
        incomplete: stats.incomplete,
        runtimeMs: stats.runtimeMs,
        waitingMs: stats.waitingMs,
        reasoningMs: stats.reasoningMs,
      };

      let earliestCreatedAtMs = DateTime.toEpochMillis(thread.createdAt);
      if (request.includeTaskAccounting !== false) {
        const familyThreads: Array<FamilyThreadAccountingRecords> = [records];
        const shellSnapshot = yield* projections
          .getShellSnapshot({ familyOf: threadId })
          .pipe(Effect.orElseSucceed(() => null));
        const partialCoverageReasons: Array<string> = [];
        if (shellSnapshot === null) {
          partialCoverageReasons.push("family_shell_snapshot_unavailable");
        }
        const otherShells =
          shellSnapshot?.threads.filter(
            (shell) => shell.id !== threadId && shell.lineage.sideChat !== true,
          ) ?? [];
        if (otherShells.length > 0) {
          const siblingEntries = yield* Effect.forEach(
            otherShells,
            (shell) =>
              projections
                .getThreadRecords(shell.id, [
                  "runs",
                  "attempts",
                  "providerThreads",
                  "providerTurns",
                  "subagents",
                  "nodes",
                  "runtimeRequests",
                  "messages",
                ])
                .pipe(Effect.orElseSucceed(() => null)),
            { concurrency: 8 },
          );
          let failedSiblingReads = 0;
          for (const sibling of siblingEntries) {
            if (sibling !== null) {
              familyThreads.push(sibling);
            } else {
              failedSiblingReads += 1;
            }
          }
          if (failedSiblingReads > 0) {
            partialCoverageReasons.push(`partial_family_thread_read:${failedSiblingReads}`);
          }
        }
        const familyInfo = collectFamilySessionInfo(familyThreads);
        if (
          familyInfo.earliestThreadCreatedAtMs !== null &&
          familyInfo.earliestThreadCreatedAtMs < earliestCreatedAtMs
        ) {
          earliestCreatedAtMs = familyInfo.earliestThreadCreatedAtMs;
        }
        taskAccountingContext = {
          rootThreadId: thread.lineage.rootThreadId,
          familyThreads,
          familySessionKeys: familyInfo.sessionKeys,
          familyProviders: familyInfo.providers,
          ...(request.coordinatorTaskId === undefined
            ? {}
            : { filterTaskId: request.coordinatorTaskId }),
          ...(request.runId === undefined ? {} : { filterRunId: request.runId }),
          ...(partialCoverageReasons.length === 0 ? {} : { partialCoverageReasons }),
        };
      }

      requested = {
        ...request,
        sinceDay: DateTime.formatIso(DateTime.makeUnsafe(earliestCreatedAtMs)).slice(
          0,
          10,
        ) as UsageSummaryInput["sinceDay"],
        untilDay: DateTime.formatIso(yield* DateTime.now).slice(
          0,
          10,
        ) as UsageSummaryInput["untilDay"],
        sessionScopes: stats.scopes,
        apiEquivalent: true,
      };
    }
    const { modelFilter: requestedFilter, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const snapshots = yield* providerRegistry.getProviders;
    const key =
      scanKey(input, settings, provisional) +
      encodeUsageRecordKey(
        snapshots.map((provider) => [
          provider.instanceId,
          provider.auth.email,
          provider.usageLimits,
        ]),
      );
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their summary.
        yield* readWindow(input, settings, provisional, taskAccountingContext).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    const summary = yield* Deferred.await(deferred);
    return threadUsage === undefined ? summary : { ...summary, threadUsage };
  });

  return { readSummary, refreshRates, awaitPersisted } as const;
});

export const layer = Layer.effect(
  UsageService,
  Effect.flatMap(ProviderDriverRegistry, (registry) => make(registry.listUsageDrivers())),
);
