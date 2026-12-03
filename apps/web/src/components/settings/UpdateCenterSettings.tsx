import {
  isReleaseBuild,
  WS_METHODS,
  type EnvironmentId,
  type QuickLocalUpdateBridgeStatus,
} from "@cobyte/contracts";
import { errorDisplayMessage } from "@cobyte/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { BotIcon, DownloadIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import {
  useStartUpdateSession,
  useUpdateSessionStartingKind,
  type UpdateSessionKind,
} from "../../hooks/useStartUpdateSession";
import { m } from "../../i18n/messages";
import { useUiLanguage } from "../../i18n/useUiLanguage";
import { getUpdateCenterBridge, useDesktopUpdateCenter } from "../../state/desktopUpdateCenter";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { isHostedByThisApp } from "../sidebar/useUpdateEverything";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const CONTROL_PLANE_PLUGIN_ID = "builtin.control-plane";

const remoteQuickUpdateCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:remote-quick-update:invoke",
  tag: WS_METHODS.pluginsInvoke,
});

interface RemoteQuickUpdateStatusPayload {
  readonly desktopRunning: boolean;
  readonly statusPath: string;
  readonly bridge: QuickLocalUpdateBridgeStatus | null;
}

interface RemoteQuickUpdateTriggerPayload {
  readonly requestId: string;
  readonly action: "check" | "install";
  readonly state: "launching" | "checked" | "rejected" | "error" | "queued";
  readonly targetVersion: string | null;
  readonly installedVersion: string;
  readonly message: string;
  readonly bridge: QuickLocalUpdateBridgeStatus | null;
}

interface RemoteEnvUpdateState {
  readonly loading: boolean;
  readonly status: RemoteQuickUpdateStatusPayload | null;
  readonly feedback: string | null;
  readonly error: string | null;
}

function RemoteQuickLocalUpdateRows() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const invoke = useAtomCommand(remoteQuickUpdateCommand, { reportFailure: false });
  const [byEnv, setByEnv] = useState<Readonly<Record<string, RemoteEnvUpdateState>>>({});

  const remoteEnvs = environments.filter(
    (env) => env.connection.phase === "connected" && !isHostedByThisApp(env),
  );
  if (remoteEnvs.length === 0) return null;

  const updateEnvState = (environmentId: EnvironmentId, patch: Partial<RemoteEnvUpdateState>) => {
    setByEnv((prev) => {
      const current = prev[environmentId] ?? {
        loading: false,
        status: null,
        feedback: null,
        error: null,
      };
      return {
        ...prev,
        [environmentId]: { ...current, ...patch },
      };
    });
  };

  const refreshEnvStatus = async (environmentId: EnvironmentId, triggerDesktopCheck: boolean) => {
    updateEnvState(environmentId, { loading: true, error: null, feedback: null });
    if (triggerDesktopCheck) {
      const checkRes = await invoke({
        environmentId,
        input: {
          pluginId: CONTROL_PLANE_PLUGIN_ID,
          method: "quickLocalUpdateTrigger",
          payload: { action: "check" },
        },
      });
      if (AsyncResult.isFailure(checkRes)) {
        updateEnvState(environmentId, {
          loading: false,
          error: errorDisplayMessage(squashAtomCommandFailure(checkRes), m),
        });
        return;
      }
      const result = checkRes.value.result as RemoteQuickUpdateTriggerPayload;
      updateEnvState(environmentId, {
        loading: false,
        status: {
          desktopRunning: result.bridge !== null,
          statusPath: "",
          bridge: result.bridge,
        },
        feedback: result.message,
      });
      return;
    }

    const res = await invoke({
      environmentId,
      input: {
        pluginId: CONTROL_PLANE_PLUGIN_ID,
        method: "quickLocalUpdateStatus",
        payload: {},
      },
    });
    if (AsyncResult.isFailure(res)) {
      updateEnvState(environmentId, {
        loading: false,
        error: errorDisplayMessage(squashAtomCommandFailure(res), m),
      });
      return;
    }
    updateEnvState(environmentId, {
      loading: false,
      status: res.value.result as RemoteQuickUpdateStatusPayload,
    });
  };

  const triggerRemoteInstall = async (
    environmentId: EnvironmentId,
    targetVersion?: string | null,
  ) => {
    updateEnvState(environmentId, { loading: true, error: null, feedback: null });
    const res = await invoke({
      environmentId,
      input: {
        pluginId: CONTROL_PLANE_PLUGIN_ID,
        method: "quickLocalUpdateTrigger",
        payload: {
          action: "install",
          ...(targetVersion ? { targetVersion } : {}),
        },
      },
    });
    if (AsyncResult.isFailure(res)) {
      updateEnvState(environmentId, {
        loading: false,
        error: errorDisplayMessage(squashAtomCommandFailure(res), m),
      });
      return;
    }
    const result = res.value.result as RemoteQuickUpdateTriggerPayload;
    updateEnvState(environmentId, {
      loading: false,
      ...(result.bridge
        ? { status: { desktopRunning: true, statusPath: "", bridge: result.bridge } }
        : {}),
      feedback: result.message,
    });
  };

  return (
    <SettingsRow
      id="remote-quick-local-update"
      title={gt("Remote Quick Local Update")}
      description={gt(
        "Check and trigger unattended Quick Local Update on connected remote Windows machines that enabled remote updates.",
      )}
    >
      <div data-testid="remote-quick-local-update-list" className="mt-2 flex flex-col gap-2">
        {remoteEnvs.map((env) => {
          const entry = byEnv[env.environmentId];
          const bridge = entry?.status?.bridge ?? null;
          const desktopRunning = entry?.status?.desktopRunning === true;
          const canInstall =
            desktopRunning &&
            bridge !== null &&
            bridge.allowRemoteQuickUpdate &&
            bridge.quickUpdateEnabled &&
            bridge.local.status === "available" &&
            !bridge.installing;

          return (
            <div
              key={env.environmentId}
              data-testid={`remote-qlu-row-${env.environmentId}`}
              className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{env.label}</span>
                  {bridge ? (
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                      {bridge.installedVersion}
                    </span>
                  ) : null}
                  {bridge?.autoInstallQuickUpdate ? (
                    <span className="rounded bg-success/15 px-1.5 py-0.5 text-2xs text-success">
                      <T>Auto-install on</T>
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={entry?.loading === true}
                    onClick={() =>
                      void refreshEnvStatus(
                        env.environmentId,
                        entry?.status !== undefined && entry.status !== null,
                      )
                    }
                  >
                    <RefreshCwIcon className="size-3" />
                    <T>Check status</T>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={entry?.loading === true || !canInstall}
                    onClick={() =>
                      void triggerRemoteInstall(env.environmentId, bridge?.local.latest)
                    }
                  >
                    <DownloadIcon className="size-3" />
                    <T>Update &amp; Restart</T>
                  </Button>
                </div>
              </div>

              {entry?.status ? (
                desktopRunning && bridge ? (
                  <div className="text-2xs text-muted-foreground">
                    {bridge.local.status === "available" && bridge.local.latest ? (
                      <T>
                        Ready package: <Var>{bridge.local.latest}</Var>
                      </T>
                    ) : (
                      <span>{bridge.local.message ?? bridge.local.status}</span>
                    )}
                    {!bridge.allowRemoteQuickUpdate ? (
                      <span className="ml-2 text-warning">
                        <T>Remote trigger disabled on this machine.</T>
                      </span>
                    ) : null}
                  </div>
                ) : (
                  <div className="text-2xs text-muted-foreground">
                    <T>Desktop client bridge is offline or running an older version.</T>
                  </div>
                )
              ) : null}

              {entry?.feedback ? (
                <div className="text-2xs text-success">{entry.feedback}</div>
              ) : null}
              {entry?.error ? (
                <div role="alert" className="text-2xs text-destructive">
                  {entry.error}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </SettingsRow>
  );
}

export function UpdateCenterSettings() {
  const state = useDesktopUpdateCenter();
  const { t } = useUiLanguage();
  const searchableSetting = useSearchableSetting();
  const startUpdateSession = useStartUpdateSession();
  const startingKind = useUpdateSessionStartingKind();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = (operation: () => Promise<unknown>) => {
    setPending(true);
    setError(null);
    void operation()
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setPending(false));
  };
  const startQuickUpdate = (kind: UpdateSessionKind) => {
    if (!state || startingKind !== null) return;
    setError(null);
    void startUpdateSession(kind, state).catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  };

  return (
    <>
      {state?.supported ? (
        <>
          <SettingsRow
            {...searchableSetting("check-updates")}
            title={t("updates.enabled")}
            description={t("updates.enabledDescription")}
            control={
              <Switch
                aria-label={t("updates.enabled")}
                checked={state.preferences.checkingEnabled}
                disabled={pending || state.installing}
                onCheckedChange={(checkingEnabled) =>
                  act(() => getUpdateCenterBridge()!.configure({ checkingEnabled }))
                }
              />
            }
          />
          {isReleaseBuild(state.build) ? null : (
            <SettingsRow
              id="ai-quick-update"
              title={t("updates.aiQuickUpdateSettingsTitle")}
              description={t("updates.aiQuickUpdateSettingsDescription")}
              control={
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="xs"
                    variant={
                      state.upstream.status === "available" || state.upstream.status === "diverged"
                        ? "default"
                        : "outline"
                    }
                    disabled={
                      pending ||
                      startingKind !== null ||
                      state.installing ||
                      state.upstream.status === "checking"
                    }
                    onClick={() => startQuickUpdate("upstream")}
                  >
                    <BotIcon className="size-3" />
                    {t(
                      startingKind === "upstream"
                        ? "updates.aiQuickUpdating"
                        : "updates.aiQuickUpdateUpstream",
                    )}
                  </Button>
                  <Button
                    size="xs"
                    variant={
                      state.repository.status === "available" ||
                      state.repository.status === "diverged"
                        ? "default"
                        : "outline"
                    }
                    disabled={
                      pending ||
                      startingKind !== null ||
                      state.installing ||
                      state.repository.status === "checking"
                    }
                    onClick={() => startQuickUpdate("repository")}
                  >
                    <BotIcon className="size-3" />
                    {t(
                      startingKind === "repository"
                        ? "updates.aiQuickUpdating"
                        : "updates.aiQuickUpdateRepository",
                    )}
                  </Button>
                </div>
              }
            />
          )}
          {state.localAllowed ? (
            <>
              <SettingsRow
                id="quick-local-update"
                title={t("updates.quick")}
                description={t("updates.quickDescription")}
                control={
                  <Switch
                    aria-label={t("updates.quick")}
                    checked={state.preferences.quickUpdateEnabled}
                    disabled={pending || state.installing}
                    onCheckedChange={(quickUpdateEnabled) =>
                      act(() => getUpdateCenterBridge()!.configure({ quickUpdateEnabled }))
                    }
                  />
                }
              >
                {state.preferences.quickUpdateEnabled ? (
                  <div className="mt-2 flex items-start justify-between gap-3">
                    <p className="min-w-0 break-all text-xs text-muted-foreground">
                      {state.preferences.sourcePath ?? t("updates.pathMissing")}
                    </p>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={pending || state.installing}
                      onClick={() => act(() => getUpdateCenterBridge()!.chooseSource())}
                    >
                      {t(state.preferences.sourcePath ? "updates.change" : "updates.choose")}
                    </Button>
                  </div>
                ) : null}
              </SettingsRow>
              {state.preferences.quickUpdateEnabled ? (
                <>
                  <SettingsRow
                    id="auto-install-quick-local-update"
                    title={t("updates.autoInstallQuick")}
                    description={t("updates.autoInstallQuickDescription")}
                    control={
                      <Switch
                        aria-label={t("updates.autoInstallQuick")}
                        checked={state.preferences.autoInstallQuickUpdate}
                        disabled={pending || state.installing}
                        onCheckedChange={(autoInstallQuickUpdate) =>
                          act(() => getUpdateCenterBridge()!.configure({ autoInstallQuickUpdate }))
                        }
                      />
                    }
                  >
                    {state.autoInstallPending ? (
                      <p className="mt-2 text-xs text-warning">
                        {t("updates.autoInstallPending")} ({state.autoInstallPending.version})
                      </p>
                    ) : null}
                  </SettingsRow>
                  <SettingsRow
                    id="allow-remote-quick-local-update"
                    title={t("updates.allowRemoteQuick")}
                    description={t("updates.allowRemoteQuickDescription")}
                    control={
                      <Switch
                        aria-label={t("updates.allowRemoteQuick")}
                        checked={state.preferences.allowRemoteQuickUpdate}
                        disabled={pending || state.installing}
                        onCheckedChange={(allowRemoteQuickUpdate) =>
                          act(() => getUpdateCenterBridge()!.configure({ allowRemoteQuickUpdate }))
                        }
                      />
                    }
                  />
                </>
              ) : null}
            </>
          ) : null}
          {error ? (
            <p role="alert" className="py-2 text-sm break-words text-destructive">
              {error}
            </p>
          ) : null}
        </>
      ) : null}
      <RemoteQuickLocalUpdateRows />
    </>
  );
}
