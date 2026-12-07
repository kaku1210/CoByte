import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  RemoteControlApnsTestResult,
  RemoteControlDiagnostics,
  RemoteControlInvitation,
  RemoteControlStatus,
  remoteControlEndpoint,
  type RemoteControlAction,
  type RemoteControlRelayStatus,
  type RemoteDeviceAccess,
  type RemoteDiagnosticChannelStatus,
  type RemoteDiagnosticTransportKind,
} from "@cobyte/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useNowSecond } from "~/hooks/useNowSecond";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";

const decodeStatus = Schema.decodeUnknownSync(RemoteControlStatus);
const decodeInvitation = Schema.decodeUnknownSync(RemoteControlInvitation);
const decodeDiagnostics = Schema.decodeUnknownSync(RemoteControlDiagnostics);
const decodeApnsTestResult = Schema.decodeUnknownSync(RemoteControlApnsTestResult);

function parseDeviceAccess(raw: string): RemoteDeviceAccess {
  if (raw === "read" || raw === "full") return raw;
  return "chat";
}

function relayBadgeVariant(
  relay: RemoteControlRelayStatus,
): "success" | "warning" | "error" | "outline" {
  switch (relay.state) {
    case "connected":
      return "success";
    case "connecting":
    case "reconnecting":
      return "warning";
    case "error":
      return "error";
    case "disabled":
    case "disconnected":
      return "outline";
  }
}

function diagnosticStatusVariant(
  status: RemoteDiagnosticChannelStatus,
): "success" | "warning" | "error" | "outline" {
  switch (status) {
    case "ready":
      return "success";
    case "degraded":
      return "warning";
    case "unreachable":
      return "error";
    case "unconfigured":
    case "unavailable":
      return "outline";
  }
}

async function copyPairingText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function postLocalControl(
  action: RemoteControlAction,
  signal: AbortSignal,
  timeoutMs = 5_000,
): Promise<unknown> {
  const bridge = window.desktopBridge;
  const primary = bridge
    ?.getLocalEnvironmentBootstraps()
    .find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
  if (!bridge || !primary?.httpBaseUrl) throw new Error("Local desktop backend unavailable.");
  const url = remoteControlEndpoint(primary.httpBaseUrl);
  const token = await bridge.getLocalEnvironmentBearerToken();
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(action),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
  if (!response.ok) throw new Error(`Remote access request failed (HTTP ${response.status}).`);
  return response.json();
}

export function RemoteControlPanel() {
  const gt = useGT();
  const now = useNowSecond();
  const [status, setStatus] = useState<RemoteControlStatus | null>(null);
  const [invitation, setInvitation] = useState("");
  const [busy, setBusy] = useState(false);
  const [access, setAccess] = useState<Record<string, RemoteDeviceAccess>>({});
  const [failed, setFailed] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [missingOrigin, setMissingOrigin] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [relayConfigOpen, setRelayConfigOpen] = useState(false);
  const [relayUrlDraft, setRelayUrlDraft] = useState("");
  const [relayHostTokenDraft, setRelayHostTokenDraft] = useState("");
  const [relayConfigSaved, setRelayConfigSaved] = useState(false);
  const [apnsConfigOpen, setApnsConfigOpen] = useState(false);
  const [apnsEnabledDraft, setApnsEnabledDraft] = useState(false);
  const [apnsTeamIdDraft, setApnsTeamIdDraft] = useState("");
  const [apnsKeyIdDraft, setApnsKeyIdDraft] = useState("");
  const [apnsBundleIdDraft, setApnsBundleIdDraft] = useState("");
  const [apnsEnvironmentDraft, setApnsEnvironmentDraft] = useState<"production" | "sandbox">(
    "production",
  );
  const [apnsPrivateKeyDraft, setApnsPrivateKeyDraft] = useState("");
  const [apnsConfigSaved, setApnsConfigSaved] = useState(false);
  const [apnsTesting, setApnsTesting] = useState(false);
  const [apnsTestFeedback, setApnsTestFeedback] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);
  const [diagnostics, setDiagnostics] = useState<RemoteControlDiagnostics | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsFailed, setDiagnosticsFailed] = useState(false);
  const read = useRef<AbortController | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const diagnosticsAbort = useRef<AbortController | null>(null);
  const apnsTestAbort = useRef<AbortController | null>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Poll the local desktop gateway while the control panel is visible; cancel its request and timer on close.
  useEffect(() => {
    let timer: number;
    let closed = false;
    const refresh = async () => {
      if (!mutation.current && document.visibilityState === "visible") {
        const controller = new AbortController();
        read.current = controller;
        try {
          const latest = decodeStatus(
            await postLocalControl({ action: "status" }, controller.signal),
          );
          if (!controller.signal.aborted) {
            setStatus(latest);
            setUnavailable(false);
            if (!latest.enabled || latest.devices.some((device) => device.state === "pending"))
              setInvitation("");
          }
        } catch {
          if (!controller.signal.aborted) setUnavailable(true);
        }
      }
      if (!closed) timer = window.setTimeout(() => void refresh(), 2_000);
    };
    void refresh();
    return () => {
      closed = true;
      clearTimeout(timer);
      read.current?.abort();
      mutation.current?.abort();
      diagnosticsAbort.current?.abort();
      apnsTestAbort.current?.abort();
    };
  }, []);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Remove the displayed single-use link and QR code when the pairing timer expires.
  useEffect(() => {
    if (!invitation) return;
    const timer = window.setTimeout(() => setInvitation(""), 60_000);
    return () => window.clearTimeout(timer);
  }, [invitation]);

  const run = async (action: RemoteControlAction) => {
    if (mutation.current) {
      if (action.action !== "pause" && action.action !== "kick") return;
      mutation.current.abort();
    }
    read.current?.abort();
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setFailed(false);
    setMissingOrigin(false);
    try {
      const data = await postLocalControl(action, controller.signal);
      if (controller.signal.aborted) return;
      if (action.action === "invite") {
        setInvitation("");
        const offer = decodeInvitation(data);
        if (!offer.clientOrigin) {
          setMissingOrigin(true);
          return;
        }
        const url = new URL(offer.clientOrigin);
        const localHttp =
          url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
        if ((url.protocol !== "https:" && !localHttp) || url.username || url.password) {
          setMissingOrigin(true);
          return;
        }
        url.hash = offer.fragment;
        setInvitation(url.href);
      } else {
        const nextStatus = decodeStatus(data);
        setStatus(nextStatus);
        if (action.action === "pause" || action.action === "confirm") setInvitation("");
        if (action.action === "configure-relay") {
          setRelayHostTokenDraft("");
          setRelayConfigSaved(true);
        }
        if (action.action === "configure-apns") {
          setApnsPrivateKeyDraft("");
          setApnsConfigSaved(true);
        }
      }
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    }
    if (mutation.current === controller) {
      if (!controller.signal.aborted) setBusy(false);
      mutation.current = null;
    }
  };

  const openRelayConfig = () => {
    setRelayUrlDraft(status?.relay?.url ?? "");
    setRelayHostTokenDraft("");
    setRelayConfigSaved(false);
    setRelayConfigOpen((prev) => !prev);
  };

  const saveRelayConfig = () => {
    setRelayConfigSaved(false);
    const trimmedUrl = relayUrlDraft.trim();
    const trimmedToken = relayHostTokenDraft.trim();
    void run({
      action: "configure-relay",
      relayUrl: trimmedUrl.length > 0 ? trimmedUrl : null,
      ...(trimmedToken.length > 0 ? { hostToken: trimmedToken } : {}),
    });
  };

  const clearRelayConfig = () => {
    setRelayUrlDraft("");
    setRelayHostTokenDraft("");
    setRelayConfigSaved(false);
    void run({ action: "configure-relay", relayUrl: null, clearHostToken: true });
  };

  const toggleLanDirect = () => {
    void run({
      action: "configure-lan-direct",
      enabled: !(status?.lanDirect?.enabled === true),
    });
  };

  const openApnsConfig = () => {
    setApnsEnabledDraft(status?.apns?.enabled === true);
    setApnsTeamIdDraft(status?.apns?.teamId ?? "");
    setApnsKeyIdDraft(status?.apns?.keyId ?? "");
    setApnsBundleIdDraft(status?.apns?.bundleId ?? "eat.didyou.cobyte");
    setApnsEnvironmentDraft(status?.apns?.environment ?? "production");
    setApnsPrivateKeyDraft("");
    setApnsConfigSaved(false);
    setApnsTestFeedback(null);
    setApnsConfigOpen((prev) => !prev);
  };

  const saveApnsConfig = () => {
    setApnsConfigSaved(false);
    setApnsTestFeedback(null);
    const trimmedPem = apnsPrivateKeyDraft.trim();
    void run({
      action: "configure-apns",
      enabled: apnsEnabledDraft,
      teamId: apnsTeamIdDraft.trim() || null,
      keyId: apnsKeyIdDraft.trim() || null,
      bundleId: apnsBundleIdDraft.trim() || null,
      environment: apnsEnvironmentDraft,
      ...(trimmedPem.length > 0 ? { privateKeyPem: trimmedPem } : {}),
    });
  };

  const clearApnsKey = () => {
    setApnsPrivateKeyDraft("");
    setApnsConfigSaved(false);
    setApnsTestFeedback(null);
    void run({
      action: "configure-apns",
      enabled: false,
      clearPrivateKey: true,
    });
  };

  const sendTestApns = async () => {
    apnsTestAbort.current?.abort();
    const controller = new AbortController();
    apnsTestAbort.current = controller;
    setApnsTesting(true);
    setApnsTestFeedback(null);
    try {
      const result = decodeApnsTestResult(
        await postLocalControl({ action: "test-apns" }, controller.signal, 15_000),
      );
      if (controller.signal.aborted) return;
      if (result.attempted === 0) {
        setApnsTestFeedback({
          ok: false,
          text: gt("No APNs-registered iOS device connected yet."),
        });
      } else if (result.ok) {
        setApnsTestFeedback({
          ok: true,
          text: gt("Test push delivered to {count} device(s).", { count: result.delivered }),
        });
      } else {
        const firstErr = result.results.find((entry) => !entry.ok);
        const detail = firstErr
          ? `${firstErr.status}${firstErr.reason ? ` ${firstErr.reason}` : ""}`
          : "unknown";
        setApnsTestFeedback({
          ok: false,
          text: gt("Test push failed ({detail}).", { detail }),
        });
      }
    } catch {
      if (!controller.signal.aborted) {
        setApnsTestFeedback({
          ok: false,
          text: gt("Test push request failed."),
        });
      }
    }
    if (apnsTestAbort.current === controller) {
      if (!controller.signal.aborted) setApnsTesting(false);
      apnsTestAbort.current = null;
    }
  };

  const handleCopyInvitation = async () => {
    if (!invitation) return;
    const copied = await copyPairingText(invitation);
    if (copied) {
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2_000);
    }
  };

  const runDiagnostics = async () => {
    diagnosticsAbort.current?.abort();
    const controller = new AbortController();
    diagnosticsAbort.current = controller;
    setDiagnosticsLoading(true);
    setDiagnosticsFailed(false);
    try {
      const report = decodeDiagnostics(
        await postLocalControl({ action: "diagnostics" }, controller.signal, 8_000),
      );
      if (!controller.signal.aborted) {
        setDiagnostics(report);
      }
    } catch {
      if (!controller.signal.aborted) {
        setDiagnosticsFailed(true);
      }
    }
    if (diagnosticsAbort.current === controller) {
      if (!controller.signal.aborted) setDiagnosticsLoading(false);
      diagnosticsAbort.current = null;
    }
  };

  const transportLabel = (kind: RemoteDiagnosticTransportKind) => {
    switch (kind) {
      case "lan-direct":
        return gt("LAN direct");
      case "go-relay":
        return gt("Go cobyte-relay");
      case "cloudflare-relay":
        return gt("Cloudflare Workers Relay");
      case "tailscale":
        return gt("Tailscale");
    }
  };

  const diagnosticStatusLabel = (channelStatus: RemoteDiagnosticChannelStatus) => {
    switch (channelStatus) {
      case "ready":
        return gt("Ready");
      case "degraded":
        return gt("Degraded");
      case "unreachable":
        return gt("Unreachable");
      case "unconfigured":
        return gt("Not configured");
      case "unavailable":
        return gt("Unavailable");
    }
  };

  const relayStatus = status?.relay;
  const lanDirectStatus = status?.lanDirect;
  const apnsStatus = status?.apns;
  const relayStateLabel =
    relayStatus?.state === "connected"
      ? gt("Relay connected")
      : relayStatus?.state === "connecting"
        ? gt("Relay connecting…")
        : relayStatus?.state === "reconnecting"
          ? gt("Relay reconnecting…")
          : relayStatus?.state === "error"
            ? gt("Relay error")
            : relayStatus?.configured
              ? gt("Relay configured")
              : gt("Direct mode");

  return (
    <section className="flex flex-col gap-2" aria-label={gt("Remote access")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-medium">{gt("Remote access")}</h3>
          {relayStatus ? (
            <Badge size="sm" variant={relayBadgeVariant(relayStatus)}>
              {relayStateLabel}
            </Badge>
          ) : null}
          {lanDirectStatus?.enabled ? (
            <Badge size="sm" variant="success">
              {gt("LAN direct")}
            </Badge>
          ) : null}
          {apnsStatus?.enabled && apnsStatus.configured ? (
            <Badge size="sm" variant="success">
              {gt("APNs ready")}
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {status ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy || diagnosticsLoading}
              onClick={() => void runDiagnostics()}
            >
              {diagnosticsLoading ? gt("Running diagnostics…") : gt("Run Diagnostics")}
            </Button>
          ) : null}
          {status ? (
            <Button size="xs" variant="ghost" disabled={busy} onClick={toggleLanDirect}>
              {lanDirectStatus?.enabled ? gt("Disable LAN direct") : gt("Enable LAN direct")}
            </Button>
          ) : null}
          {status ? (
            <Button size="xs" variant="ghost" disabled={busy} onClick={openApnsConfig}>
              {apnsConfigOpen ? gt("Hide APNs settings") : gt("Configure APNs")}
            </Button>
          ) : null}
          {status ? (
            <Button size="xs" variant="ghost" disabled={busy} onClick={openRelayConfig}>
              {relayConfigOpen ? gt("Hide relay settings") : gt("Configure relay")}
            </Button>
          ) : null}
          {status?.enabled && (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void run({ action: "invite" })}
            >
              {gt("Pair device")}
            </Button>
          )}
          <Button
            size="xs"
            variant="outline"
            disabled={!status || (!status.enabled && busy)}
            onClick={() => void run({ action: status?.enabled ? "pause" : "enable" })}
          >
            {status?.enabled ? gt("Pause remote access") : gt("Enable remote access")}
          </Button>
        </div>
      </div>
      {relayStatus?.url ? (
        <p className="truncate font-mono text-2xs text-muted-foreground">{relayStatus.url}</p>
      ) : null}
      {relayStatus?.lastError ? (
        <p className="text-xs text-destructive">{relayStatus.lastError}</p>
      ) : null}
      {relayConfigOpen ? (
        <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/20 p-2.5">
          <p className="text-2xs text-muted-foreground">
            {gt(
              "Connect this host to a self-hosted cobyte-relay server so your remote PC CoByte Desktop or mobile browser can pair over zero-knowledge E2EE.",
            )}
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-foreground">{gt("Relay WSS URL")}</span>
              <Input
                size="sm"
                value={relayUrlDraft}
                onChange={(event) => setRelayUrlDraft(event.target.value)}
                placeholder="wss://relay.example.com"
                disabled={busy}
                spellCheck={false}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-foreground">
                {relayStatus?.hasHostToken
                  ? gt("Operator host token (saved)")
                  : gt("Operator host token")}
              </span>
              <Input
                size="sm"
                type="password"
                value={relayHostTokenDraft}
                onChange={(event) => setRelayHostTokenDraft(event.target.value)}
                placeholder={
                  relayStatus?.hasHostToken
                    ? gt("Leave blank to keep saved token")
                    : gt("32–256 character secret token")
                }
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-2xs text-muted-foreground">
              {relayConfigSaved
                ? gt("Relay settings saved securely.")
                : gt("Stored in the host secret store; never exposed in pairing links.")}
            </span>
            <div className="flex items-center gap-1.5">
              {relayStatus?.configured || relayStatus?.hasHostToken ? (
                <Button size="xs" variant="ghost" disabled={busy} onClick={clearRelayConfig}>
                  {gt("Clear relay")}
                </Button>
              ) : null}
              <Button size="xs" variant="outline" disabled={busy} onClick={saveRelayConfig}>
                {gt("Save relay")}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {apnsConfigOpen ? (
        <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/20 p-2.5">
          <p className="text-2xs text-muted-foreground">
            {gt(
              "Send encrypted iOS push alerts directly from this PC to Apple APNs. Relay never receives your .p8 key, device tokens, or notification content.",
            )}
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-foreground">{gt("Apple Team ID")}</span>
              <Input
                size="sm"
                value={apnsTeamIdDraft}
                onChange={(event) => setApnsTeamIdDraft(event.target.value)}
                placeholder="ABCDE12345"
                disabled={busy}
                spellCheck={false}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-foreground">{gt("Apple Key ID")}</span>
              <Input
                size="sm"
                value={apnsKeyIdDraft}
                onChange={(event) => setApnsKeyIdDraft(event.target.value)}
                placeholder="12345ABCDE"
                disabled={busy}
                spellCheck={false}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-foreground">{gt("iOS Bundle ID")}</span>
              <Input
                size="sm"
                value={apnsBundleIdDraft}
                onChange={(event) => setApnsBundleIdDraft(event.target.value)}
                placeholder="eat.didyou.cobyte"
                disabled={busy}
                spellCheck={false}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-foreground">{gt("APNs environment")}</span>
              <select
                aria-label={gt("APNs environment")}
                value={apnsEnvironmentDraft}
                onChange={(event) =>
                  setApnsEnvironmentDraft(
                    event.currentTarget.value === "sandbox" ? "sandbox" : "production",
                  )
                }
                disabled={busy}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
              >
                <option value="production">{gt("Production")}</option>
                <option value="sandbox">{gt("Sandbox")}</option>
              </select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-2xs font-medium text-foreground">
              {apnsStatus?.hasPrivateKey
                ? gt("APNs .p8 private key (saved)")
                : gt("APNs .p8 private key")}
            </span>
            <textarea
              aria-label={gt("APNs .p8 private key")}
              rows={3}
              value={apnsPrivateKeyDraft}
              onChange={(event) => setApnsPrivateKeyDraft(event.target.value)}
              placeholder={
                apnsStatus?.hasPrivateKey
                  ? gt("Leave blank to keep saved .p8 key")
                  : // oxlint-disable-next-line cobyte/no-untranslated-copy -- Standard PKCS#8 PEM header marker is protocol syntax.
                    "-----BEGIN PRIVATE KEY-----"
              }
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-md border border-input bg-background px-2 py-1.5 font-mono text-2xs"
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-2xs text-foreground">
              <input
                type="checkbox"
                checked={apnsEnabledDraft}
                onChange={(event) => setApnsEnabledDraft(event.currentTarget.checked)}
                disabled={busy}
              />
              <span>{gt("Enable direct APNs notifications")}</span>
            </label>
            <div className="flex items-center gap-1.5">
              {apnsStatus?.hasPrivateKey ? (
                <Button size="xs" variant="ghost" disabled={busy} onClick={clearApnsKey}>
                  {gt("Clear APNs key")}
                </Button>
              ) : null}
              {apnsStatus?.configured && apnsStatus.enabled ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || apnsTesting}
                  onClick={() => void sendTestApns()}
                >
                  {apnsTesting ? gt("Sending test...") : gt("Send test push")}
                </Button>
              ) : null}
              <Button size="xs" variant="outline" disabled={busy} onClick={saveApnsConfig}>
                {gt("Save APNs")}
              </Button>
            </div>
          </div>
          {apnsTestFeedback ? (
            <span
              className={
                apnsTestFeedback.ok ? "text-2xs text-foreground" : "text-2xs text-destructive"
              }
            >
              {apnsTestFeedback.text}
            </span>
          ) : null}
          <span className="text-2xs text-muted-foreground">
            {apnsConfigSaved
              ? gt("APNs settings saved securely.")
              : gt("Stored in the OS credential store; never returned in plaintext.")}
          </span>
        </div>
      ) : null}
      {(failed || unavailable) && (
        <p role="alert" className="text-xs text-destructive">
          {gt("Remote access request failed.")}
        </p>
      )}
      {diagnosticsFailed ? (
        <p role="alert" className="text-xs text-destructive">
          {gt("Diagnostics check failed.")}
        </p>
      ) : null}
      {diagnostics ? (
        <div
          aria-label={gt("Connectivity & security diagnostics")}
          className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/20 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium">
                {gt("Connectivity & security diagnostics")}
              </span>
              <span className="font-mono text-2xs text-muted-foreground">
                <time dateTime={new Date(diagnostics.checkedAt).toISOString()}>
                  {new Date(diagnostics.checkedAt).toLocaleTimeString()}
                </time>
              </span>
            </div>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                diagnosticsAbort.current?.abort();
                diagnosticsAbort.current = null;
                setDiagnosticsLoading(false);
                setDiagnostics(null);
                setDiagnosticsFailed(false);
              }}
            >
              {gt("Hide diagnostics")}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge size="sm" variant={diagnostics.security.e2eeReady ? "success" : "error"}>
              {diagnostics.security.e2eeReady ? gt("E2EE ready") : gt("E2EE unavailable")}
            </Badge>
            <Badge size="sm" variant={diagnostics.security.popReady ? "success" : "error"}>
              {diagnostics.security.popReady ? gt("PoP ready") : gt("PoP unavailable")}
            </Badge>
            <Badge size="sm" variant={diagnostics.security.killSwitchReady ? "success" : "error"}>
              {diagnostics.security.killSwitchReady
                ? gt("Kill switch armed")
                : gt("Kill switch unavailable")}
            </Badge>
            <Badge
              size="sm"
              variant={diagnostics.security.originPolicyCompliant ? "success" : "warning"}
            >
              {diagnostics.security.originPolicyCompliant
                ? gt("Origin policy OK")
                : gt("Origin policy issue")}
            </Badge>
            <Badge size="sm" variant="outline">
              {gt("Tunnels: {count}", { count: diagnostics.activeTunnelCount })}
            </Badge>
            <Badge size="sm" variant="outline">
              {gt("Paired: {count}", { count: diagnostics.pairedDeviceCount })}
            </Badge>
            <Badge size="sm" variant="outline">
              {gt("Streams: {count}", { count: diagnostics.activeStreamCount })}
            </Badge>
          </div>
          <div className="flex flex-col gap-1.5">
            {diagnostics.transports.map((channel) => (
              <div
                key={channel.kind}
                className="flex flex-col gap-0.5 rounded border border-border/50 bg-background/50 px-2 py-1.5 text-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">
                      {transportLabel(channel.kind)}
                    </span>
                    <Badge size="sm" variant={diagnosticStatusVariant(channel.status)}>
                      {diagnosticStatusLabel(channel.status)}
                    </Badge>
                    {channel.wssHandshakeCompliant !== null ? (
                      <Badge
                        size="sm"
                        variant={channel.wssHandshakeCompliant ? "success" : "warning"}
                      >
                        {channel.wssHandshakeCompliant ? gt("WSS OK") : gt("WSS check failed")}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="font-mono text-muted-foreground">
                    {channel.rttMs !== null ? `${channel.rttMs} ms` : "-"}
                  </span>
                </div>
                {channel.endpoint ? (
                  <span className="truncate font-mono text-muted-foreground">
                    {channel.endpoint}
                  </span>
                ) : null}
                {channel.detail ? (
                  <span className="text-muted-foreground">{channel.detail}</span>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {missingOrigin && (
        <p role="alert" className="text-xs">
          {gt("Configure a trusted client URL on the host before pairing.")}
        </p>
      )}
      {invitation && (
        <div className="flex flex-col items-start gap-2">
          <QRCodeSvg value={invitation} size={176} title={gt("Pair device")} />
          <div className="flex w-full items-center gap-2">
            <input
              aria-label={gt("Pairing link")}
              readOnly
              value={invitation}
              onFocus={(event) => event.currentTarget.select()}
              className="w-full text-xs"
            />
            <Button size="xs" variant="outline" onClick={() => void handleCopyInvitation()}>
              {copiedLink ? gt("Copied") : gt("Copy link")}
            </Button>
          </div>
        </div>
      )}
      {status?.enabled && status.devices.length === 0 && (
        <span className="text-xs text-muted-foreground">{gt("No remote devices")}</span>
      )}
      {status?.devices.map((device) => (
        <div
          key={device.deviceId}
          className="flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <span className="break-all font-mono">{device.deviceId}</span>
          {device.state === "pending" && device.sas ? (
            <div className="flex items-center gap-2">
              <span>
                {gt("Compare both codes")} <strong className="font-mono">{device.sas}</strong>
              </span>
              <select
                aria-label={gt("Device access")}
                value={access[device.deviceId] ?? "chat"}
                onChange={(event) =>
                  setAccess({
                    ...access,
                    [device.deviceId]: parseDeviceAccess(event.currentTarget.value),
                  })
                }
              >
                <option value="chat">{gt("Conversation")}</option>
                <option value="full">{gt("Full control")}</option>
                <option value="read">{gt("Read only")}</option>
              </select>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run({
                    action: "confirm",
                    deviceId: device.deviceId,
                    access: access[device.deviceId] ?? "chat",
                    sas: device.sas!,
                  })
                }
              >
                {gt("Codes match")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
              <select
                aria-label={gt("Paired device access")}
                value={device.access ?? "chat"}
                disabled={busy}
                onChange={(event) =>
                  void run({
                    action: "set-access",
                    deviceId: device.deviceId,
                    access: parseDeviceAccess(event.currentTarget.value),
                  })
                }
                className="h-6 rounded border border-input bg-background px-1.5 text-2xs text-foreground"
              >
                <option value="chat">{gt("Conversation")}</option>
                <option value="full">{gt("Full control")}</option>
                <option value="read">{gt("Read only")}</option>
              </select>
              <span>
                {device.streaming
                  ? gt("Live stream")
                  : now - device.lastSeen <= 30_000
                    ? gt("Recently active")
                    : gt("Last active")}{" "}
                <time dateTime={new Date(device.lastSeen).toISOString()}>
                  {new Date(device.lastSeen).toLocaleTimeString()}
                </time>
              </span>
            </div>
          )}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void run({ action: "kick", deviceId: device.deviceId })}
          >
            {gt("Disconnect device")}
          </Button>
        </div>
      ))}
    </section>
  );
}
