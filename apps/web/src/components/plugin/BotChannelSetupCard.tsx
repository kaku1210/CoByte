import { createEnvironmentRpcCommand } from "@cobyte/client-runtime/state/runtime";
import { WS_METHODS, type EnvironmentId } from "@cobyte/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  InfoIcon,
  KeyRoundIcon,
  LinkIcon,
  PlayIcon,
  PlugIcon,
  PowerIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UnplugIcon,
} from "lucide-react";
import { useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import { readLocalApi } from "../../localApi";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

const channelSetupInvokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:bot-channel:setup-invoke",
  tag: WS_METHODS.pluginsInvoke,
});

export type OfficialChannelPluginId =
  | "builtin.channel-qq-official"
  | "builtin.channel-feishu"
  | "builtin.channel-dingtalk"
  | "builtin.channel-telegram"
  | "builtin.channel-wecom";

export interface BotChannelCatalogItem {
  readonly pluginId: string;
  readonly name: string;
  readonly official: boolean;
  readonly defaultEnabled: boolean;
  readonly enabled: boolean;
  readonly transportMode: "websocket" | "long-polling" | "webhook" | "loopback-webhook";
  readonly zeroPublicIp: boolean;
  readonly secretConfigured: boolean;
  readonly allowlistConfigured: boolean;
  readonly connectionState: "disconnected" | "connecting" | "connected" | "error" | "webhook-ready";
  readonly consoleUrl: string;
  readonly supportsLocalImport: boolean;
  readonly riskNotice?: string | undefined;
}

export interface ChannelActivityEntry {
  readonly id: string;
  readonly at: string;
  readonly channelId?: string;
  readonly direction: "inbound" | "outbound" | "diagnostic";
  readonly kind: string;
  readonly summary: string;
  readonly ok: boolean;
}

export interface OfficialChannelStatusDetail {
  readonly pluginId?: string;
  readonly enabled?: boolean;
  readonly appId?: string;
  readonly sandbox?: boolean;
  readonly domain?: "feishu" | "lark";
  readonly transportMode?: "websocket" | "long-polling" | "webhook";
  readonly autoConnect?: boolean;
  readonly webhookRoute?: string;
  readonly rateLimitPerMin?: number;
  readonly clientId?: string;
  readonly robotCode?: string;
  readonly apiBaseUrl?: string;
  readonly pollingIntervalSec?: number;
  readonly corpId?: string;
  readonly agentId?: string;
  readonly clientSecretRef?: string;
  readonly appSecretRef?: string;
  readonly verificationTokenRef?: string;
  readonly encryptKeyRef?: string;
  readonly botTokenRef?: string;
  readonly corpSecretRef?: string;
  readonly callbackTokenRef?: string;
  readonly encodingAesKeyRef?: string;
  readonly secretConfigured?: boolean;
  readonly verificationTokenConfigured?: boolean;
  readonly encryptKeyConfigured?: boolean;
  readonly callbackTokenConfigured?: boolean;
  readonly encodingAesKeyConfigured?: boolean;
  readonly callbackReady?: boolean;
  readonly allowedUserIds?: ReadonlyArray<string>;
  readonly allowedGroupIds?: ReadonlyArray<string>;
  readonly requireAtInGroup?: boolean;
  readonly allowlistConfigured?: boolean;
  readonly connectionState?: "disconnected" | "connecting" | "connected" | "error";
  readonly lastError?: string;
  readonly botUsername?: string;
  readonly recentActivity?: ReadonlyArray<ChannelActivityEntry>;
}

interface QqLocalConfigDetection {
  readonly found: boolean;
  readonly sourcePath?: string;
  readonly appId?: string;
  readonly hasClientSecret?: boolean;
  readonly boundUserCount?: number;
  readonly boundGroupCount?: number;
  readonly conflictAdvice?: string;
  readonly conflictWarning?: string;
}

interface PairingCodeResult {
  readonly scope: "private" | "group";
  readonly command: string;
  readonly telegramCommand: string;
  readonly expiresAt: string;
  readonly maxFailedAttempts: number;
}

interface TestConnectionResult {
  readonly ok: boolean;
  readonly url?: string;
  readonly status?: number;
  readonly botUsername?: string;
  readonly botOpenId?: string;
  readonly gatewayReachable?: boolean;
  readonly error?: string;
}

interface SimResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly replyText?: string;
}

interface ChannelDraft {
  readonly appId?: string;
  readonly sandbox?: boolean;
  readonly domain?: "feishu" | "lark";
  readonly transportMode?: "websocket" | "webhook";
  readonly autoConnect?: boolean;
  readonly rateLimitPerMin?: string;
  readonly clientId?: string;
  readonly robotCode?: string;
  readonly pollingIntervalSec?: string;
  readonly corpId?: string;
  readonly agentId?: string;
  readonly allowedUserIds?: string;
  readonly allowedGroupIds?: string;
  readonly requireAtInGroup?: boolean;
}

function parseCommaIds(raw: string): ReadonlyArray<string> {
  return raw
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function canPickDesktopFolder(): boolean {
  return typeof window !== "undefined" && typeof window.desktopBridge?.pickFolder === "function";
}

function resolveWebhookDisplayUrl(routePath: string): string {
  try {
    return resolvePrimaryEnvironmentHttpUrl(routePath);
  } catch {
    return routePath;
  }
}

function getChannelDisplayName(
  pluginId: OfficialChannelPluginId,
  gt: ReturnType<typeof useGT>,
): string {
  switch (pluginId) {
    case "builtin.channel-qq-official":
      return gt("QQ Official Bot");
    case "builtin.channel-feishu":
      return gt("Feishu / Lark Official Bot");
    case "builtin.channel-dingtalk":
      return gt("DingTalk Official Bot");
    case "builtin.channel-telegram":
      return gt("Telegram Official Bot");
    case "builtin.channel-wecom":
      return gt("WeCom Official App");
  }
}

function getChannelSetupGuide(
  pluginId: OfficialChannelPluginId,
  gt: ReturnType<typeof useGT>,
): string {
  switch (pluginId) {
    case "builtin.channel-qq-official":
      return gt(
        "Official QQ Open Platform v2 (OAuth2 + Gateway WebSocket). Zero public IP needed and zero ban risk. Supports one-click read-only import from an existing local DeskCourier config.",
      );
    case "builtin.channel-feishu":
      return gt(
        "Official Feishu / Lark Long Connection (WebSocket). Zero public IP needed. Enter App ID and App Secret from the Developer Console, enable, then connect.",
      );
    case "builtin.channel-dingtalk":
      return gt(
        "Official DingTalk Stream Mode (WebSocket). Zero public IP needed. Enter Client ID (AppKey), optional Robot Code, and Client Secret, then connect.",
      );
    case "builtin.channel-telegram":
      return gt(
        "Official Telegram Bot API Long Polling. Paste your @BotFather Bot Token into ServerSecretStore, enable, and approve Decision Gates directly with inline buttons.",
      );
    case "builtin.channel-wecom":
      return gt(
        "Official WeCom Self-Built App (HTTPS callback + AES-256-CBC). Configure CorpID, AgentID, and the three secrets in ServerSecretStore, then paste the callback URL in WeCom Admin.",
      );
  }
}

function isOfficialChannelPluginId(pluginId: string): pluginId is OfficialChannelPluginId {
  return (
    pluginId === "builtin.channel-qq-official" ||
    pluginId === "builtin.channel-feishu" ||
    pluginId === "builtin.channel-dingtalk" ||
    pluginId === "builtin.channel-telegram" ||
    pluginId === "builtin.channel-wecom"
  );
}

export function isOfficialBotChannelId(pluginId: string): pluginId is OfficialChannelPluginId {
  return isOfficialChannelPluginId(pluginId);
}

export function BotChannelSetupCard({
  pluginId,
  channel,
  detail,
  activeBotId,
  environmentId,
  configMtimeMs,
  busy,
  onBusyChange,
  onSuccess,
  onError,
  onReload,
  onConfigSaved,
}: {
  readonly pluginId: OfficialChannelPluginId;
  readonly channel: BotChannelCatalogItem;
  readonly detail: OfficialChannelStatusDetail | null;
  readonly activeBotId: string | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly configMtimeMs: number | undefined;
  readonly busy: boolean;
  readonly onBusyChange: (nextBusy: boolean) => void;
  readonly onSuccess: (message: string) => void;
  readonly onError: (message: string) => void;
  readonly onReload: () => Promise<void>;
  readonly onConfigSaved: () => void;
}) {
  const gt = useGT();
  const runInvoke = useAtomCommand(channelSetupInvokeCommand);

  const [draft, setDraft] = useState<ChannelDraft>({});
  const [secretPrimary, setSecretPrimary] = useState("");
  const [secretSecondary, setSecretSecondary] = useState("");
  const [secretTertiary, setSecretTertiary] = useState("");

  const [customImportDir, setCustomImportDir] = useState("");
  const [localDetection, setLocalDetection] = useState<QqLocalConfigDetection | null>(null);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [pairingResult, setPairingResult] = useState<PairingCodeResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [simChatType, setSimChatType] = useState<"private" | "group">("private");
  const [simSenderId, setSimSenderId] = useState(
    pluginId === "builtin.channel-telegram" ? "10001" : "user-1",
  );
  const [simGroupId, setSimGroupId] = useState(
    pluginId === "builtin.channel-telegram" ? "-10010001" : "group-1",
  );
  const [simText, setSimText] = useState("/status");
  const [simResult, setSimResult] = useState<SimResult | null>(null);
  const detailLoadedForChannel = detail?.pluginId === pluginId;

  const supportsGroups = pluginId !== "builtin.channel-wecom";
  const supportsLongConnection =
    pluginId === "builtin.channel-dingtalk" ||
    pluginId === "builtin.channel-telegram" ||
    ((pluginId === "builtin.channel-qq-official" || pluginId === "builtin.channel-feishu") &&
      (draft.transportMode ?? detail?.transportMode ?? "websocket") === "websocket");
  const showsWebhookUrl =
    pluginId === "builtin.channel-wecom" ||
    ((pluginId === "builtin.channel-qq-official" || pluginId === "builtin.channel-feishu") &&
      (draft.transportMode ?? detail?.transportMode ?? "websocket") === "webhook");

  const appIdValue = draft.appId ?? detail?.appId ?? "";
  const sandboxValue = draft.sandbox ?? detail?.sandbox ?? false;
  const domainValue = draft.domain ?? detail?.domain ?? "feishu";
  const transportModeValue =
    draft.transportMode ?? (detail?.transportMode === "webhook" ? "webhook" : "websocket");
  const autoConnectValue = draft.autoConnect ?? detail?.autoConnect ?? true;
  const rateLimitValue = draft.rateLimitPerMin ?? String(detail?.rateLimitPerMin ?? 60);
  const clientIdValue = draft.clientId ?? detail?.clientId ?? "";
  const robotCodeValue = draft.robotCode ?? detail?.robotCode ?? "";
  const pollingIntervalValue = draft.pollingIntervalSec ?? String(detail?.pollingIntervalSec ?? 2);
  const corpIdValue = draft.corpId ?? detail?.corpId ?? "";
  const agentIdValue = draft.agentId ?? detail?.agentId ?? "";
  const allowedUsersValue = draft.allowedUserIds ?? (detail?.allowedUserIds ?? []).join(", ");
  const allowedGroupsValue = draft.allowedGroupIds ?? (detail?.allowedGroupIds ?? []).join(", ");
  const requireAtValue = draft.requireAtInGroup ?? detail?.requireAtInGroup ?? true;

  const webhookRoute =
    detail?.webhookRoute ??
    (pluginId === "builtin.channel-wecom"
      ? "/api/plugins/builtin.channel-wecom/webhook"
      : pluginId === "builtin.channel-feishu"
        ? "/api/plugins/builtin.channel-feishu/webhook"
        : "/api/plugins/builtin.channel-qq-official/webhook");
  const webhookUrl = resolveWebhookDisplayUrl(webhookRoute);

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1_500);
    } catch {
      // Ignore clipboard failures in headless browsers.
    }
  };

  const handleToggleEnabled = async () => {
    if (!environmentId) return;
    onBusyChange(true);
    const nextEnabled = !channel.enabled;
    const res = await runInvoke({
      environmentId,
      input: {
        pluginId: "builtin.control-plane",
        method: "setEnabled",
        payload: {
          pluginId,
          enabled: nextEnabled,
          expectedMtimeMs: configMtimeMs,
        },
      },
    });
    if (AsyncResult.isSuccess(res)) {
      onSuccess(nextEnabled ? gt("Official channel enabled.") : gt("Official channel disabled."));
      onConfigSaved();
      await onReload();
    } else {
      onError(gt("Failed to update channel enabled state."));
    }
    onBusyChange(false);
  };

  const canBrowseLocalFolder = canPickDesktopFolder();

  const handleDetectLocalQq = async (dirOverride?: string) => {
    if (!environmentId || pluginId !== "builtin.channel-qq-official") return;
    const targetDir = (dirOverride ?? customImportDir).trim();
    onBusyChange(true);
    const res = await runInvoke({
      environmentId,
      input: {
        pluginId: "builtin.channel-qq-official",
        method: "detectLocalConfig",
        payload: targetDir ? { customDir: targetDir } : {},
      },
    });
    if (AsyncResult.isSuccess(res) && res.value.result) {
      const result = res.value.result as QqLocalConfigDetection;
      setLocalDetection(result);
      if (result.found) {
        onSuccess(gt("Detected local QQ Official Bot configuration (read-only)."));
      } else {
        onError(gt("No local QQ Official Bot config found in standard or custom directories."));
      }
    } else {
      onError(gt("Failed to scan for local QQ Official Bot configuration."));
    }
    onBusyChange(false);
  };

  const handleBrowseLocalQqFolder = async () => {
    if (!canBrowseLocalFolder) return;
    const api = readLocalApi();
    if (!api) return;
    try {
      const picked = await api.dialogs.pickFolder(
        customImportDir.trim() ? { initialPath: customImportDir.trim() } : undefined,
      );
      if (!picked) return;
      setCustomImportDir(picked);
      await handleDetectLocalQq(picked);
    } catch {
      onError(gt("Failed to open folder picker."));
    }
  };

  const handleImportLocalQq = async () => {
    if (!environmentId || pluginId !== "builtin.channel-qq-official") return;
    onBusyChange(true);
    const customDir = customImportDir.trim();
    const res = await runInvoke({
      environmentId,
      input: {
        pluginId: "builtin.channel-qq-official",
        method: "importLocalConfig",
        payload: customDir ? { customDir } : {},
      },
    });
    if (AsyncResult.isSuccess(res)) {
      setDraft({});
      onSuccess(
        gt(
          "Imported QQ Official AppID, allowlist, and Client Secret into CoByte ServerSecretStore (source files untouched).",
        ),
      );
      onConfigSaved();
      await onReload();
    } else {
      onError(gt("Failed to import local QQ Official Bot configuration."));
    }
    onBusyChange(false);
  };

  const handleSaveConfig = async () => {
    if (!environmentId) return;
    const patch: Record<string, unknown> = {
      allowedUserIds: parseCommaIds(allowedUsersValue),
    };

    if (pluginId === "builtin.channel-qq-official") {
      const rate = Number.parseInt(rateLimitValue, 10);
      if (!Number.isFinite(rate) || rate < 1 || rate > 600) {
        onError(gt("Rate limit must be an integer between 1 and 600 requests/min."));
        return;
      }
      patch.appId = appIdValue.trim();
      patch.sandbox = sandboxValue;
      patch.transportMode = transportModeValue;
      patch.autoConnect = autoConnectValue;
      patch.rateLimitPerMin = rate;
      patch.allowedGroupIds = parseCommaIds(allowedGroupsValue);
      patch.requireAtInGroup = requireAtValue;
    } else if (pluginId === "builtin.channel-feishu") {
      const rate = Number.parseInt(rateLimitValue, 10);
      if (!Number.isFinite(rate) || rate < 1 || rate > 600) {
        onError(gt("Rate limit must be an integer between 1 and 600 requests/min."));
        return;
      }
      patch.domain = domainValue;
      patch.appId = appIdValue.trim();
      patch.transportMode = transportModeValue;
      patch.autoConnect = autoConnectValue;
      patch.rateLimitPerMin = rate;
      patch.allowedGroupIds = parseCommaIds(allowedGroupsValue);
      patch.requireAtInGroup = requireAtValue;
    } else if (pluginId === "builtin.channel-dingtalk") {
      patch.clientId = clientIdValue.trim();
      patch.robotCode = robotCodeValue.trim();
      patch.autoConnect = autoConnectValue;
      patch.allowedGroupIds = parseCommaIds(allowedGroupsValue);
      patch.requireAtInGroup = requireAtValue;
    } else if (pluginId === "builtin.channel-telegram") {
      const pollSec = Number.parseInt(pollingIntervalValue, 10);
      if (!Number.isFinite(pollSec) || pollSec < 1 || pollSec > 30) {
        onError(gt("Polling interval must be an integer between 1 and 30 seconds."));
        return;
      }
      patch.pollingIntervalSec = pollSec;
      patch.autoConnect = autoConnectValue;
      patch.allowedGroupIds = parseCommaIds(allowedGroupsValue);
      patch.requireAtInGroup = requireAtValue;
    } else if (pluginId === "builtin.channel-wecom") {
      const rate = Number.parseInt(rateLimitValue, 10);
      if (!Number.isFinite(rate) || rate < 1 || rate > 600) {
        onError(gt("Rate limit must be an integer between 1 and 600 requests/min."));
        return;
      }
      patch.corpId = corpIdValue.trim();
      patch.agentId = agentIdValue.trim();
      patch.rateLimitPerMin = rate;
    }

    onBusyChange(true);
    const res = await runInvoke({
      environmentId,
      input: {
        pluginId: "builtin.control-plane",
        method: "patchConfig",
        payload: {
          pluginId,
          expectedMtimeMs: configMtimeMs,
          patch,
        },
      },
    });
    if (AsyncResult.isSuccess(res)) {
      setDraft({});
      onSuccess(gt("Channel configuration saved to plugins.yml."));
      onConfigSaved();
      await onReload();
    } else {
      onError(gt("Failed to save channel configuration. Check field formats and retry."));
      onConfigSaved();
    }
    onBusyChange(false);
  };

  const handleSaveSecrets = async () => {
    if (!environmentId) return;
    const payload: Record<string, string> = {};
    if (pluginId === "builtin.channel-qq-official" || pluginId === "builtin.channel-dingtalk") {
      if (secretPrimary.trim()) payload.clientSecret = secretPrimary.trim();
    } else if (pluginId === "builtin.channel-feishu") {
      if (secretPrimary.trim()) payload.appSecret = secretPrimary.trim();
      if (secretSecondary.trim()) payload.verificationToken = secretSecondary.trim();
      if (secretTertiary.trim()) payload.encryptKey = secretTertiary.trim();
    } else if (pluginId === "builtin.channel-telegram") {
      if (secretPrimary.trim()) payload.botToken = secretPrimary.trim();
    } else if (pluginId === "builtin.channel-wecom") {
      if (secretPrimary.trim()) payload.corpSecret = secretPrimary.trim();
      if (secretSecondary.trim()) payload.callbackToken = secretSecondary.trim();
      if (secretTertiary.trim()) payload.encodingAesKey = secretTertiary.trim();
    }
    if (Object.keys(payload).length === 0) return;

    setSecretPrimary("");
    setSecretSecondary("");
    setSecretTertiary("");
    onBusyChange(true);
    const res = await runInvoke({
      environmentId,
      input: { pluginId, method: "setSecrets", payload },
    });
    if (AsyncResult.isSuccess(res)) {
      onSuccess(gt("Secrets saved securely in ServerSecretStore."));
      await onReload();
    } else {
      onError(gt("Failed to store channel secrets. Check secret format and ServerSecretStore."));
    }
    onBusyChange(false);
  };

  const handleClearSecrets = async () => {
    if (!environmentId) return;
    onBusyChange(true);
    const res = await runInvoke({
      environmentId,
      input: { pluginId, method: "clearSecrets", payload: {} },
    });
    if (AsyncResult.isSuccess(res)) {
      onSuccess(gt("Channel secrets cleared from ServerSecretStore."));
      await onReload();
    } else {
      onError(gt("Failed to clear channel secrets."));
    }
    onBusyChange(false);
  };

  const handleTestConnection = async () => {
    if (!environmentId) return;
    onBusyChange(true);
    setTestResult(null);
    const res = await runInvoke({
      environmentId,
      input: { pluginId, method: "testConnection", payload: {} },
    });
    if (AsyncResult.isSuccess(res) && res.value.result) {
      setTestResult(res.value.result as TestConnectionResult);
      await onReload();
    } else {
      onError(gt("Connection check failed."));
    }
    onBusyChange(false);
  };

  const handleConnectAction = async (method: "connect" | "disconnect") => {
    if (!environmentId) return;
    onBusyChange(true);
    const res = await runInvoke({
      environmentId,
      input: { pluginId, method, payload: {} },
    });
    if (AsyncResult.isSuccess(res)) {
      onSuccess(method === "connect" ? gt("Channel connected.") : gt("Channel disconnected."));
      await onReload();
    } else {
      onError(
        method === "connect"
          ? gt("Failed to connect channel. Verify it is enabled and credentials are configured.")
          : gt("Failed to disconnect channel."),
      );
    }
    onBusyChange(false);
  };

  const handleCreatePairingCode = async (scope: "private" | "group") => {
    if (!environmentId) return;
    onBusyChange(true);
    const res = await runInvoke({
      environmentId,
      input: { pluginId, method: "startPairing", payload: { scope } },
    });
    if (AsyncResult.isSuccess(res) && res.value.result) {
      setPairingResult(res.value.result as PairingCodeResult);
      onSuccess(gt("Generated one-time 15-minute pairing command."));
    } else {
      onError(gt("Failed to generate pairing code."));
    }
    onBusyChange(false);
  };

  const handleSimulate = async () => {
    if (!environmentId || !simText.trim()) return;
    onBusyChange(true);
    setSimResult(null);
    const res = await runInvoke({
      environmentId,
      input: {
        pluginId,
        method: "simulateInbound",
        payload: {
          ...(supportsGroups ? { chatType: simChatType } : {}),
          userId: simSenderId.trim(),
          ...(supportsGroups && simChatType === "group"
            ? { groupId: simGroupId.trim(), mentionedBot: true }
            : {}),
          text: simText.trim(),
          botId: activeBotId,
        },
      },
    });
    if (AsyncResult.isSuccess(res) && res.value.result) {
      setSimResult(res.value.result as SimResult);
      await onReload();
    } else {
      onError(gt("Local channel simulation failed."));
    }
    onBusyChange(false);
  };

  const recentActivity = detail?.recentActivity ?? [];
  const hasAnySecretDraft = Boolean(
    secretPrimary.trim() || secretSecondary.trim() || secretTertiary.trim(),
  );

  return (
    <section
      data-cobyte-channel-setup={pluginId}
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheckIcon className="size-4 text-success" />
          <h4 className="text-xs font-semibold text-foreground">
            {getChannelDisplayName(pluginId, gt)}
          </h4>
          <span className="rounded bg-success/15 px-1.5 py-0.5 font-mono text-3xs text-success">
            <T>Official</T>
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            {channel.connectionState}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <a
            href={channel.consoleUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-2xs text-foreground hover:bg-muted"
          >
            <ExternalLinkIcon className="size-3" />
            <T>Official Console</T>
          </a>
          <Button
            type="button"
            size="xs"
            variant={channel.enabled ? "outline" : "default"}
            disabled={busy || !environmentId}
            onClick={() => void handleToggleEnabled()}
          >
            <PowerIcon className="size-3.5" />
            {channel.enabled ? <T>Disable</T> : <T>Enable</T>}
          </Button>
        </div>
      </div>

      <p className="text-2xs text-muted-foreground">{getChannelSetupGuide(pluginId, gt)}</p>

      {!channel.enabled ? (
        <div className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-2xs text-muted-foreground">
          <T>
            This channel is currently disabled (default off). You can finish importing or entering
            credentials below before enabling live connections.
          </T>
        </div>
      ) : null}

      {detail?.lastError ? (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 font-mono text-2xs text-warning">
          {detail.lastError}
        </div>
      ) : null}

      {/* QQ Official One-Click Read-Only Local Config Import */}
      {pluginId === "builtin.channel-qq-official" ? (
        <div
          data-cobyte-qq-local-import="true"
          className="flex flex-col gap-2 rounded-md border border-primary/30 bg-primary/5 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <DownloadIcon className="size-3.5 text-primary" />
              <T>Reuse Existing Local QQ Official Config (Read-Only)</T>
            </span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || !environmentId}
              onClick={() => void handleDetectLocalQq()}
            >
              <T>Detect Local Config</T>
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <input
              type="text"
              aria-label={gt("Optional local QQ config directory")}
              value={customImportDir}
              onChange={(e) => setCustomImportDir(e.target.value)}
              placeholder={gt(
                "Optional DeskCourier folder, .local path, or qq-official.credentials.json",
              )}
              className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 font-mono text-2xs text-foreground"
            />
            {canBrowseLocalFolder ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || !environmentId}
                onClick={() => void handleBrowseLocalQqFolder()}
              >
                <FolderOpenIcon className="size-3.5" />
                <T>Browse Folder</T>
              </Button>
            ) : null}
          </div>
          {localDetection?.found ? (
            <div className="flex flex-col gap-1.5 rounded border border-border bg-background/80 p-2 text-2xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-foreground">
                  <T>
                    AppID: <Var>{localDetection.appId ?? "-"}</Var> · Secret:{" "}
                    <Var>{localDetection.hasClientSecret ? gt("Present") : gt("Missing")}</Var> ·
                    Users: <Var>{localDetection.boundUserCount ?? 0}</Var> · Groups:{" "}
                    <Var>{localDetection.boundGroupCount ?? 0}</Var>
                  </T>
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={busy || !environmentId}
                  onClick={() => void handleImportLocalQq()}
                >
                  <CheckCircle2Icon className="size-3.5" />
                  <T>Import &amp; Save</T>
                </Button>
              </div>
              {localDetection.sourcePath ? (
                <span className="truncate font-mono text-3xs text-muted-foreground">
                  {localDetection.sourcePath}
                </span>
              ) : null}
              {localDetection.conflictWarning ? (
                <div className="flex items-start gap-1.5 text-warning">
                  <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" />
                  <span>{localDetection.conflictWarning}</span>
                </div>
              ) : null}
              {localDetection.conflictAdvice ? (
                <div className="flex items-start gap-1.5 text-muted-foreground">
                  <InfoIcon className="mt-0.5 size-3 shrink-0" />
                  <span>
                    <T>
                      Note: Avoid running DeskCourier --qq-official and CoByte QQ Official
                      simultaneously with the same AppID, as Tencent single-shard Gateway
                      disconnects duplicate sessions.
                    </T>
                  </span>
                </div>
              ) : null}
            </div>
          ) : localDetection ? (
            <div className="flex items-start gap-1.5 rounded border border-border bg-background/80 p-2 text-2xs text-muted-foreground">
              <InfoIcon className="mt-0.5 size-3 shrink-0" />
              <span>
                <T>
                  No local config was auto-detected. Pick your DeskCourier or .local folder, or
                  paste the path to qq-official.credentials.json, then run Detect Local Config
                  again.
                </T>
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Webhook URL copy box when applicable */}
      {showsWebhookUrl ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs">
          <span className="text-muted-foreground">
            <T>Webhook URL:</T>
          </span>
          <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground">
            {webhookUrl}
          </code>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void copyText("webhook", webhookUrl)}
          >
            <CopyIcon className="size-3.5" />
            {copiedKey === "webhook" ? <T>Copied</T> : <T>Copy</T>}
          </Button>
        </div>
      ) : null}

      {/* Non-Secret Configuration Fields */}
      <div className="grid gap-2 sm:grid-cols-2">
        {pluginId === "builtin.channel-qq-official" || pluginId === "builtin.channel-feishu" ? (
          <>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">
                <T>App ID</T>
              </span>
              <input
                type="text"
                aria-label={gt("Channel App ID")}
                value={appIdValue}
                onChange={(e) => setDraft((prev) => ({ ...prev, appId: e.target.value }))}
                placeholder={
                  pluginId === "builtin.channel-qq-official"
                    ? gt("e.g. 1906342119")
                    : gt("e.g. cli_a1b2c3d4e5")
                }
                className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">
                <T>Transport Mode</T>
              </span>
              <select
                aria-label={gt("Transport Mode")}
                value={transportModeValue}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    transportMode: e.target.value === "webhook" ? "webhook" : "websocket",
                  }))
                }
                className="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
              >
                <option value="websocket">
                  {gt("WebSocket Long Connection (Zero Public IP)")}
                </option>
                <option value="webhook">{gt("HTTPS Webhook Callback")}</option>
              </select>
            </label>
          </>
        ) : null}

        {pluginId === "builtin.channel-feishu" ? (
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">
              <T>Service Region</T>
            </span>
            <select
              aria-label={gt("Feishu Region")}
              value={domainValue}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  domain: e.target.value === "lark" ? "lark" : "feishu",
                }))
              }
              className="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
            >
              <option value="feishu">{gt("Feishu CN (open.feishu.cn)")}</option>
              <option value="lark">{gt("Lark International (open.larksuite.com)")}</option>
            </select>
          </label>
        ) : null}

        {pluginId === "builtin.channel-dingtalk" ? (
          <>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">
                <T>Client ID (AppKey)</T>
              </span>
              <input
                type="text"
                aria-label={gt("DingTalk Client ID")}
                value={clientIdValue}
                onChange={(e) => setDraft((prev) => ({ ...prev, clientId: e.target.value }))}
                placeholder={gt("dingxxxxxxxx")}
                className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">
                <T>Robot Code (Optional)</T>
              </span>
              <input
                type="text"
                aria-label={gt("DingTalk Robot Code")}
                value={robotCodeValue}
                onChange={(e) => setDraft((prev) => ({ ...prev, robotCode: e.target.value }))}
                placeholder={gt("Defaults to Client ID")}
                className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
              />
            </label>
          </>
        ) : null}

        {pluginId === "builtin.channel-telegram" ? (
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">
              <T>Long Polling Timeout (sec)</T>
            </span>
            <input
              type="number"
              min={1}
              max={30}
              aria-label={gt("Telegram Polling Timeout")}
              value={pollingIntervalValue}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, pollingIntervalSec: e.target.value }))
              }
              className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
            />
          </label>
        ) : null}

        {pluginId === "builtin.channel-wecom" ? (
          <>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">
                <T>CorpID</T>
              </span>
              <input
                type="text"
                aria-label={gt("WeCom CorpID")}
                value={corpIdValue}
                onChange={(e) => setDraft((prev) => ({ ...prev, corpId: e.target.value }))}
                placeholder={gt("wwxxxxxxxx")}
                className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">
                <T>AgentID</T>
              </span>
              <input
                type="text"
                aria-label={gt("WeCom AgentID")}
                value={agentIdValue}
                onChange={(e) => setDraft((prev) => ({ ...prev, agentId: e.target.value }))}
                placeholder={gt("1000002")}
                className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
              />
            </label>
          </>
        ) : null}

        <label className="flex flex-col gap-1 text-xs">
          <span className="text-muted-foreground">
            <T>Allowed User IDs (comma-separated)</T>
          </span>
          <input
            type="text"
            aria-label={gt("Allowed User IDs")}
            value={allowedUsersValue}
            onChange={(e) => setDraft((prev) => ({ ...prev, allowedUserIds: e.target.value }))}
            placeholder={gt("Use pairing code below or enter IDs")}
            className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
          />
        </label>

        {supportsGroups ? (
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-muted-foreground">
              <T>Allowed Group IDs (comma-separated)</T>
            </span>
            <input
              type="text"
              aria-label={gt("Allowed Group IDs")}
              value={allowedGroupsValue}
              onChange={(e) => setDraft((prev) => ({ ...prev, allowedGroupIds: e.target.value }))}
              placeholder={gt("Optional group OpenIDs / Chat IDs")}
              className="rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
            />
          </label>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          {pluginId === "builtin.channel-qq-official" ? (
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={sandboxValue}
                onChange={(e) => setDraft((prev) => ({ ...prev, sandbox: e.target.checked }))}
              />
              <span>
                <T>Sandbox environment</T>
              </span>
            </label>
          ) : null}
          {pluginId !== "builtin.channel-wecom" ? (
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={autoConnectValue}
                onChange={(e) => setDraft((prev) => ({ ...prev, autoConnect: e.target.checked }))}
              />
              <span>
                <T>Auto-connect when enabled</T>
              </span>
            </label>
          ) : null}
          {supportsGroups ? (
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={requireAtValue}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, requireAtInGroup: e.target.checked }))
                }
              />
              <span>
                <T>Require @bot in groups</T>
              </span>
            </label>
          ) : null}
          {pluginId === "builtin.channel-qq-official" ||
          pluginId === "builtin.channel-feishu" ||
          pluginId === "builtin.channel-wecom" ? (
            <label className="inline-flex items-center gap-1.5">
              <span className="text-muted-foreground">
                <T>Rate limit/min:</T>
              </span>
              <input
                type="number"
                min={1}
                max={600}
                value={rateLimitValue}
                onChange={(e) => setDraft((prev) => ({ ...prev, rateLimitPerMin: e.target.value }))}
                className="w-16 rounded-md border border-input bg-background px-2 py-0.5 font-mono text-xs text-foreground"
              />
            </label>
          ) : null}
        </div>
        <Button
          type="button"
          size="xs"
          variant="default"
          disabled={busy || !environmentId || !detailLoadedForChannel}
          onClick={() => void handleSaveConfig()}
        >
          <T>Save Channel Config</T>
        </Button>
      </div>

      {/* Masked ServerSecretStore Inputs */}
      <div className="flex flex-col gap-2 border-t border-border pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            <KeyRoundIcon className="size-3.5 text-primary" />
            <T>Credentials (ServerSecretStore only, never written to plugins.yml)</T>
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            {channel.secretConfigured ? gt("Configured") : gt("Not configured")}
          </span>
        </div>

        <div className="grid gap-1.5 sm:grid-cols-2">
          <input
            type="password"
            aria-label={gt("Primary Channel Secret")}
            autoComplete="new-password"
            value={secretPrimary}
            onChange={(e) => setSecretPrimary(e.target.value)}
            placeholder={
              pluginId === "builtin.channel-telegram"
                ? gt("Bot Token from @BotFather")
                : pluginId === "builtin.channel-feishu"
                  ? gt("App Secret")
                  : pluginId === "builtin.channel-wecom"
                    ? gt("Corp Secret")
                    : gt("Client Secret")
            }
            className="rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground"
          />

          {pluginId === "builtin.channel-feishu" || pluginId === "builtin.channel-wecom" ? (
            <input
              type="password"
              aria-label={gt("Secondary Channel Secret")}
              autoComplete="new-password"
              value={secretSecondary}
              onChange={(e) => setSecretSecondary(e.target.value)}
              placeholder={
                pluginId === "builtin.channel-feishu"
                  ? gt("Verification Token (required for Webhook mode)")
                  : gt("Callback Token")
              }
              className="rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground"
            />
          ) : null}

          {pluginId === "builtin.channel-feishu" || pluginId === "builtin.channel-wecom" ? (
            <input
              type="password"
              aria-label={gt("Tertiary Channel Secret")}
              autoComplete="new-password"
              value={secretTertiary}
              onChange={(e) => setSecretTertiary(e.target.value)}
              placeholder={
                pluginId === "builtin.channel-feishu"
                  ? gt("Encrypt Key (optional for Webhook)")
                  : gt("EncodingAESKey (43 chars)")
              }
              className="rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground"
            />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={busy || !environmentId || !hasAnySecretDraft}
            onClick={() => void handleSaveSecrets()}
          >
            <T>Save Secrets</T>
          </Button>
          {channel.secretConfigured ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || !environmentId}
              onClick={() => void handleClearSecrets()}
            >
              <Trash2Icon className="size-3.5" />
              <T>Clear Secrets</T>
            </Button>
          ) : null}
        </div>
      </div>

      {/* Connection Controls & One-Time Pairing Code */}
      <div className="flex flex-col gap-2 border-t border-border pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            <T>Connection, Pairing Code &amp; Local Simulator</T>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || !environmentId}
              onClick={() => void handleTestConnection()}
            >
              <T>Test Connection</T>
            </Button>
            {supportsLongConnection ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy || !environmentId || !channel.enabled}
                  onClick={() => void handleConnectAction("connect")}
                >
                  <PlugIcon className="size-3.5" />
                  <T>Connect</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy || !environmentId || !channel.enabled}
                  onClick={() => void handleConnectAction("disconnect")}
                >
                  <UnplugIcon className="size-3.5" />
                  <T>Disconnect</T>
                </Button>
              </>
            ) : null}
          </div>
        </div>

        {testResult ? (
          <div
            className={`rounded-md border px-2.5 py-1.5 font-mono text-2xs ${
              testResult.ok
                ? "border-success/30 bg-success/10 text-success"
                : "border-error/30 bg-error-surface text-error"
            }`}
          >
            {testResult.ok
              ? [
                  gt("Authentication and connectivity verified."),
                  testResult.botUsername ? `@${testResult.botUsername}` : "",
                  testResult.botOpenId ? testResult.botOpenId : "",
                  testResult.url ? `(${testResult.url})` : "",
                ]
                  .filter((part) => part.length > 0)
                  .join(" ")
              : testResult.error || gt("Connection test failed.")}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy || !environmentId || !channel.enabled}
            onClick={() => void handleCreatePairingCode("private")}
          >
            <LinkIcon className="size-3.5" />
            <T>Private Pairing Code</T>
          </Button>
          {supportsGroups ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy || !environmentId || !channel.enabled}
              onClick={() => void handleCreatePairingCode("group")}
            >
              <LinkIcon className="size-3.5" />
              <T>Group Pairing Code</T>
            </Button>
          ) : null}
        </div>

        {pairingResult ? (
          <div
            data-cobyte-pairing-code="true"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-2.5 py-1.5 text-2xs"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <code className="font-mono text-foreground">
                {pluginId === "builtin.channel-telegram"
                  ? pairingResult.telegramCommand
                  : pairingResult.command}
              </code>
              <span className="text-3xs text-muted-foreground">
                <T>
                  Send this one-time command to your bot before <Var>{pairingResult.expiresAt}</Var>
                  .
                </T>
              </span>
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() =>
                void copyText(
                  "pairing",
                  pluginId === "builtin.channel-telegram"
                    ? pairingResult.telegramCommand
                    : pairingResult.command,
                )
              }
            >
              <CopyIcon className="size-3.5" />
              {copiedKey === "pairing" ? <T>Copied</T> : <T>Copy</T>}
            </Button>
          </div>
        ) : null}

        {/* Local Simulator */}
        <div className="flex flex-wrap gap-1.5">
          {supportsGroups ? (
            <select
              aria-label={gt("Channel Simulation Chat Type")}
              value={simChatType}
              onChange={(e) => setSimChatType(e.target.value === "group" ? "group" : "private")}
              className="rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
            >
              <option value="private">{gt("Private")}</option>
              <option value="group">{gt("Group")}</option>
            </select>
          ) : null}
          <input
            type="text"
            aria-label={gt("Channel Simulation Sender ID")}
            value={simSenderId}
            onChange={(e) => setSimSenderId(e.target.value)}
            placeholder={gt("Sender ID")}
            className="w-28 rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
          />
          {supportsGroups && simChatType === "group" ? (
            <input
              type="text"
              aria-label={gt("Channel Simulation Group ID")}
              value={simGroupId}
              onChange={(e) => setSimGroupId(e.target.value)}
              placeholder={gt("Group ID")}
              className="w-28 rounded-md border border-input bg-background px-2 py-1 font-mono text-xs text-foreground"
            />
          ) : null}
          <input
            type="text"
            aria-label={gt("Channel Simulation Message")}
            value={simText}
            onChange={(e) => setSimText(e.target.value)}
            placeholder={gt("/status or prompt text")}
            className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground"
          />
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy || !environmentId || !channel.enabled || !simText.trim()}
            onClick={() => void handleSimulate()}
          >
            <PlayIcon className="size-3.5" />
            <T>Simulate</T>
          </Button>
        </div>

        {simResult ? (
          <pre
            data-cobyte-channel-sim-result="true"
            className="max-h-24 overflow-auto rounded-md border border-border bg-muted/30 p-2 font-mono text-3xs whitespace-pre-wrap text-foreground"
          >
            {`${simResult.accepted ? "ACCEPTED" : "REJECTED"} (${simResult.reason})${simResult.replyText ? `\n${simResult.replyText}` : ""}`}
          </pre>
        ) : null}
      </div>

      {recentActivity.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-border pt-2">
          <span className="text-2xs font-medium text-muted-foreground">
            <T>Recent Channel Activity</T>
          </span>
          <div className="flex max-h-28 flex-col gap-1 overflow-auto font-mono text-3xs">
            {recentActivity.slice(0, 10).map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded bg-muted/30 px-2 py-1"
              >
                <span className="truncate text-foreground">{`[${item.direction}/${item.kind}] ${item.summary}`}</span>
                <span className={item.ok ? "text-success" : "text-warning"}>
                  {item.ok ? gt("OK") : gt("DENY")}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
