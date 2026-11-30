import { OtlpHeadersFromString, OtlpProtocol } from "@cobyte/shared/observability";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

export const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

const optionalBoolean = (name: string) =>
  Config.Boolean(name).pipe(Config.option, Config.map(Option.getOrElse(() => false)));

const commaSeparatedStrings = (name: string) =>
  trimmedString(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: trimmedString("XDG_CONFIG_HOME"),
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  cobyteHome: trimmedString("COBYTE_HOME").pipe(
    Config.flatMap((primary) =>
      Option.isSome(primary) ? Config.succeed(primary) : trimmedString("COBYTE_HOME"),
    ),
  ),
  devServerUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option),
  appUserModelIdOverride: trimmedString("COBYTE_DESKTOP_APP_USER_MODEL_ID").pipe(
    Config.flatMap((primary) =>
      Option.isSome(primary)
        ? Config.succeed(primary)
        : trimmedString("COBYTE_DESKTOP_APP_USER_MODEL_ID"),
    ),
  ),
  devRemoteCoByteServerEntryPath: trimmedString("COBYTE_DEV_REMOTE_T3_SERVER_ENTRY_PATH"),
  configuredBackendPort: Config.Port("COBYTE_PORT").pipe(Config.option),
  commitHashOverride: trimmedString("COBYTE_COMMIT_HASH"),
  desktopLanHostOverride: trimmedString("COBYTE_DESKTOP_LAN_HOST"),
  desktopHttpsEndpointUrls: commaSeparatedStrings("COBYTE_DESKTOP_HTTPS_ENDPOINTS"),
  otlpTracesUrl: trimmedString("COBYTE_OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedString("COBYTE_OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedString("COBYTE_OTLP_LOGS_URL"),
  otlpExportIntervalMs: Config.Int("COBYTE_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "COBYTE_OTLP_HEADERS").pipe(Config.option),
  otlpProtocol: Config.schema(OtlpProtocol, "COBYTE_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  desktopLauncherPath: trimmedString("COBYTE_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  disableAutoUpdate: optionalBoolean("COBYTE_DISABLE_AUTO_UPDATE"),
  mockUpdates: optionalBoolean("COBYTE_DESKTOP_MOCK_UPDATES"),
  mockUpdateServerPort: Config.Port("COBYTE_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(
    Config.withDefault(3000),
  ),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
