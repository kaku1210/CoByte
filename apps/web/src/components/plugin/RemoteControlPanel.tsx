import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  RemoteControlInvitation,
  RemoteControlStatus,
  remoteControlEndpoint,
  type RemoteControlAction,
} from "@cobyte/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useNowSecond } from "~/hooks/useNowSecond";
import { Button } from "../ui/button";
import { QRCodeSvg } from "../ui/qr-code";

const decodeStatus = Schema.decodeUnknownSync(RemoteControlStatus);
const decodeInvitation = Schema.decodeUnknownSync(RemoteControlInvitation);

async function postLocalControl(
  action: RemoteControlAction,
  signal: AbortSignal,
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
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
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
  const [access, setAccess] = useState<Record<string, "read" | "chat">>({});
  const [failed, setFailed] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [missingOrigin, setMissingOrigin] = useState(false);
  const read = useRef<AbortController | null>(null);
  const mutation = useRef<AbortController | null>(null);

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
        setStatus(decodeStatus(data));
        if (action.action === "pause" || action.action === "confirm") setInvitation("");
      }
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (mutation.current === controller) {
        if (!controller.signal.aborted) setBusy(false);
        mutation.current = null;
      }
    }
  };

  return (
    <section className="flex flex-col gap-2" aria-label={gt("Remote access")}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium">{gt("Remote access")}</h3>
        <div className="flex gap-2">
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
      {(failed || unavailable) && (
        <p role="alert" className="text-xs text-destructive">
          {gt("Remote access request failed.")}
        </p>
      )}
      {missingOrigin && (
        <p role="alert" className="text-xs">
          {gt("Configure a trusted client URL on the host before pairing.")}
        </p>
      )}
      {invitation && (
        <div className="flex flex-col items-start gap-2">
          <QRCodeSvg value={invitation} size={176} title={gt("Pair device")} />
          <input
            aria-label={gt("Pairing link")}
            readOnly
            value={invitation}
            onFocus={(event) => event.currentTarget.select()}
            className="w-full text-xs"
          />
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
                    [device.deviceId]: event.currentTarget.value === "read" ? "read" : "chat",
                  })
                }
              >
                <option value="chat">{gt("Conversation")}</option>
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
            <span className="text-muted-foreground">
              {device.access && (
                <>{device.access === "read" ? gt("Read only") : gt("Conversation")} · </>
              )}
              {device.streaming
                ? gt("Live stream")
                : now - device.lastSeen <= 30_000
                  ? gt("Recently active")
                  : gt("Last active")}{" "}
              <time dateTime={new Date(device.lastSeen).toISOString()}>
                {new Date(device.lastSeen).toLocaleTimeString()}
              </time>
            </span>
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
