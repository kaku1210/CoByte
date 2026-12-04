import type { DesktopRelayConnectionSummary, DesktopRelayPairBeginResult } from "@cobyte/contracts";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  MessageSquareIcon,
  PlusIcon,
  RadioIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UnplugIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { CoByteRelayWorkspaceDialog } from "./CoByteRelayWorkspaceDialog";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

function readRelayError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function phaseBadgeVariant(
  phase: DesktopRelayConnectionSummary["phase"],
): "success" | "warning" | "error" | "info" | "outline" {
  switch (phase) {
    case "connected":
      return "success";
    case "connecting":
    case "pairing":
    case "reconnecting":
      return "warning";
    case "awaiting-confirmation":
      return "info";
    case "revoked":
    case "error":
      return "error";
    case "idle":
    case "disconnected":
      return "outline";
  }
}

export function CoByteRelayPairForm({
  onPaired,
}: {
  readonly onPaired: (connection: DesktopRelayConnectionSummary) => void;
}) {
  const gt = useGT();
  const relayConnector = window.desktopBridge?.relayConnector;
  const [invitationUrl, setInvitationUrl] = useState("");
  const [label, setLabel] = useState("");
  const [pending, setPending] = useState<DesktopRelayPairBeginResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleBeginPairing = async () => {
    if (!relayConnector) return;
    const trimmedUrl = invitationUrl.trim();
    if (!trimmedUrl) {
      setError(gt("Paste the pairing link from your home PC's Control Center → Remote access."));
      return;
    }
    setBusy(true);
    setError(null);
    const trimmedLabel = label.trim();
    const result = await relayConnector
      .beginPairing({
        invitationUrl: trimmedUrl,
        ...(trimmedLabel.length > 0 ? { label: trimmedLabel } : {}),
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((cause: unknown) => ({ ok: false as const, cause }));
    setBusy(false);
    if (!result.ok) {
      setError(readRelayError(result.cause, gt("Could not start E2EE relay pairing.")));
      return;
    }
    setPending(result.value);
    setInvitationUrl("");
  };

  const handleConfirmPairing = async () => {
    if (!relayConnector || !pending) return;
    setBusy(true);
    setError(null);
    const result = await relayConnector
      .confirmPairing({
        connectionId: pending.connection.connectionId,
        sas: pending.sas,
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((cause: unknown) => ({ ok: false as const, cause }));
    setBusy(false);
    if (!result.ok) {
      setError(readRelayError(result.cause, gt("Could not complete relay pairing.")));
      return;
    }
    setPending(null);
    setLabel("");
    onPaired(result.value);
  };

  const handleCancelPairing = async () => {
    if (!relayConnector || !pending) return;
    setBusy(true);
    await relayConnector
      .cancelPairing({ connectionId: pending.connection.connectionId })
      .catch(() => undefined);
    setBusy(false);
    setPending(null);
    setError(null);
  };

  if (pending) {
    const formattedSas = `${pending.sas.slice(0, 3)} ${pending.sas.slice(3)}`;
    return (
      <div className="space-y-4">
        <div className="flex flex-col items-center gap-2 rounded-lg border border-border bg-muted/20 p-4 text-center">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <ShieldCheckIcon className="size-4 text-primary" />
            <span>{gt("Compare 6-digit E2EE fingerprint with host PC")}</span>
          </div>
          <div className="font-mono text-2xl font-semibold tracking-widest text-foreground">
            {formattedSas}
          </div>
          <p className="text-xs text-muted-foreground">
            {gt(
              "Verify these 6 digits match on {host}, click Codes match on the host PC, then click Complete pairing here.",
              { host: pending.connection.label },
            )}
          </p>
        </div>
        {error ? (
          <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void handleCancelPairing()}>
            <T>Cancel</T>
          </Button>
          <Button variant="default" disabled={busy} onClick={() => void handleConfirmPairing()}>
            <CheckIcon className="size-3.5" />
            {busy ? gt("Verifying…") : gt("Complete pairing")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          {gt("CoByte Relay pairing link")}
        </span>
        <Input
          value={invitationUrl}
          onChange={(event) => setInvitationUrl(event.target.value)}
          placeholder="https://relay.example.com/#code=…"
          disabled={busy}
          spellCheck={false}
        />
      </label>
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          {gt("Host nickname (optional)")}
        </span>
        <Input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={gt("Home PC")}
          disabled={busy}
          spellCheck={false}
        />
      </label>
      <p className="text-2xs text-muted-foreground">
        {gt(
          "On your home PC, open Control Center → Remote access, enable remote access, and click Pair device to generate a 60-second E2EE link.",
        )}
      </p>
      {error ? (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <Button
        variant="outline"
        className="w-full"
        disabled={busy || invitationUrl.trim().length === 0}
        onClick={() => void handleBeginPairing()}
      >
        <ShieldCheckIcon className="size-3.5" />
        {busy ? gt("Starting E2EE handshake…") : gt("Start E2EE pairing")}
      </Button>
    </div>
  );
}

export function CoByteRelayConnectionsSection() {
  const gt = useGT();
  const relayConnector = window.desktopBridge?.relayConnector;
  const [connections, setConnections] = useState<readonly DesktopRelayConnectionSummary[]>([]);
  const [pairDialogOpen, setPairDialogOpen] = useState(false);
  const [workspaceConnectionId, setWorkspaceConnectionId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Load saved relay connections and subscribe to live main-process status pushes.
  useEffect(() => {
    if (!relayConnector) return;
    let active = true;
    void relayConnector
      .listConnections()
      .then((list) => {
        if (active) setConnections(list);
      })
      .catch(() => undefined);

    const unsubscribe = relayConnector.onEvent((event) => {
      if (!active) return;
      if (event.type === "connection-updated") {
        setConnections((prev) => {
          const exists = prev.some((item) => item.connectionId === event.connection.connectionId);
          if (!exists) return [...prev, event.connection];
          return prev.map((item) =>
            item.connectionId === event.connection.connectionId ? event.connection : item,
          );
        });
      } else if (event.type === "connection-removed") {
        setConnections((prev) => prev.filter((item) => item.connectionId !== event.connectionId));
        setWorkspaceConnectionId((current) => (current === event.connectionId ? null : current));
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [relayConnector]);

  if (!relayConnector) return null;

  const phaseLabel = (phase: DesktopRelayConnectionSummary["phase"]) => {
    switch (phase) {
      case "connected":
        return gt("Connected");
      case "connecting":
        return gt("Connecting…");
      case "pairing":
        return gt("Pairing…");
      case "awaiting-confirmation":
        return gt("Awaiting host confirmation");
      case "reconnecting":
        return gt("Reconnecting…");
      case "disconnected":
        return gt("Disconnected");
      case "revoked":
        return gt("Access revoked");
      case "error":
        return gt("Connection error");
      case "idle":
        return gt("Idle");
    }
  };

  const handleConfirmPending = async (connection: DesktopRelayConnectionSummary) => {
    if (!connection.sas) return;
    setBusyId(connection.connectionId);
    const result = await relayConnector
      .confirmPairing({ connectionId: connection.connectionId, sas: connection.sas })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setBusyId(null);
    if (!result.ok) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not complete pairing"),
          description: readRelayError(result.error, gt("Confirm the code on the host PC first.")),
        }),
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("CoByte Relay connected"),
      description: gt("{host} is now connected with end-to-end encryption.", {
        host: result.value.label,
      }),
    });
  };

  const handleReconnect = async (connectionId: string) => {
    setBusyId(connectionId);
    const result = await relayConnector
      .reconnect({ connectionId })
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setBusyId(null);
    if (!result.ok) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not reconnect"),
          description: readRelayError(result.error, gt("Failed to reach the remote host.")),
        }),
      );
    }
  };

  const handleDisconnect = async (connectionId: string) => {
    setBusyId(connectionId);
    await relayConnector.disconnect({ connectionId }).catch(() => undefined);
    setBusyId(null);
  };

  const handleRemove = async (connection: DesktopRelayConnectionSummary) => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Remove CoByte Relay connection to {host}?\nThis deletes the saved E2EE keys for this host on this PC.",
        { host: connection.label },
      ),
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    setBusyId(connection.connectionId);
    const result = await relayConnector
      .removeConnection({ connectionId: connection.connectionId })
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setBusyId(null);
    if (!result.ok) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Remove relay connection"),
          description: readRelayError(result.error, gt("Connection error")),
        }),
      );
    }
  };

  const workspaceConnection =
    connections.find((item) => item.connectionId === workspaceConnectionId) ?? null;

  return (
    <>
      <SettingsSection
        id="cobyte-relay-connections"
        title={gt("CoByte Relay connections")}
        icon={<RadioIcon aria-hidden className="size-4" />}
        headerAction={
          <Button size="xs" variant="ghost-muted" onClick={() => setPairDialogOpen(true)}>
            <PlusIcon className="size-3" />
            <span>{gt("Connect via CoByte Relay")}</span>
          </Button>
        }
      >
        {connections.length === 0 ? (
          <div className={ITEM_ROW_CLASSNAME}>
            <div className="flex flex-col gap-1">
              <span className="text-sm font-medium text-foreground">
                {gt("No CoByte Relay hosts connected")}
              </span>
              <span className="text-xs text-muted-foreground">
                {gt(
                  "Connect this PC desktop app to another CoByte host over a zero-knowledge cobyte-relay using ECDH/ECDSA E2EE + 6-digit SAS pairing.",
                )}
              </span>
            </div>
          </div>
        ) : (
          connections.map((connection) => {
            const busy = busyId === connection.connectionId;
            return (
              <div key={connection.connectionId} className={ITEM_ROW_CLASSNAME}>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {connection.label}
                        </span>
                        <Badge size="sm" variant={phaseBadgeVariant(connection.phase)}>
                          {phaseLabel(connection.phase)}
                        </Badge>
                        <Badge size="sm" variant="outline">
                          {connection.hasRouteToken ? gt("Relay E2EE") : gt("Direct E2EE")}
                        </Badge>
                        {connection.access ? (
                          <Badge size="sm" variant="secondary">
                            {connection.access === "read" ? gt("Read only") : gt("Conversation")}
                          </Badge>
                        ) : null}
                        {(connection.pendingHostApprovalCount ?? 0) > 0 ? (
                          <Badge size="sm" variant="warning">
                            {gt("{count} pending approval(s)", {
                              count: connection.pendingHostApprovalCount ?? 0,
                            })}
                          </Badge>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span className="truncate font-mono">{connection.endpointOrigin}</span>
                        {connection.phase === "connected" ? (
                          <span>
                            {gt("{projects} projects · {threads} threads", {
                              projects: connection.projectCount,
                              threads: connection.threadCount,
                            })}
                          </span>
                        ) : null}
                        {connection.outboxCount > 0 ? (
                          <span>{gt("{count} queued", { count: connection.outboxCount })}</span>
                        ) : null}
                        {connection.lastSeen ? (
                          <span>
                            {gt("Last active")}{" "}
                            <time dateTime={new Date(connection.lastSeen).toISOString()}>
                              {new Date(connection.lastSeen).toLocaleTimeString()}
                            </time>
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {connection.phase === "awaiting-confirmation" && connection.sas ? (
                        <>
                          <Badge size="sm" variant="info">
                            {gt("SAS {code}", { code: connection.sas })}
                          </Badge>
                          <Button
                            size="xs"
                            variant="default"
                            disabled={busy}
                            onClick={() => void handleConfirmPending(connection)}
                          >
                            <CheckIcon className="size-3" />
                            {gt("Complete pairing")}
                          </Button>
                        </>
                      ) : null}
                      {connection.phase === "connected" ? (
                        <>
                          <Button
                            size="xs"
                            variant="default"
                            disabled={busy}
                            onClick={() => setWorkspaceConnectionId(connection.connectionId)}
                          >
                            <MessageSquareIcon className="size-3" />
                            {gt("Open messages")}
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void handleDisconnect(connection.connectionId)}
                          >
                            <UnplugIcon className="size-3" />
                            {gt("Disconnect")}
                          </Button>
                        </>
                      ) : connection.phase !== "awaiting-confirmation" ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void handleReconnect(connection.connectionId)}
                        >
                          <RefreshCwIcon className="size-3" />
                          {gt("Reconnect")}
                        </Button>
                      ) : null}
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        disabled={busy}
                        aria-label={gt("Remove relay connection")}
                        onClick={() => void handleRemove(connection)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                  {connection.lastError ? (
                    <p className="text-xs text-destructive">{connection.lastError}</p>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </SettingsSection>

      <Dialog open={pairDialogOpen} onOpenChange={setPairDialogOpen}>
        <DialogPopup className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{gt("Connect via CoByte Relay")}</DialogTitle>
            <DialogDescription>
              {gt(
                "Pair this desktop app with a remote CoByte host using zero-knowledge E2EE and device PoP verification.",
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <CoByteRelayPairForm
              onPaired={(connection) => {
                setPairDialogOpen(false);
                toastManager.add({
                  type: "success",
                  title: gt("CoByte Relay connected"),
                  description: gt("{host} is now connected with end-to-end encryption.", {
                    host: connection.label,
                  }),
                });
              }}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      <CoByteRelayWorkspaceDialog
        connection={workspaceConnection}
        open={workspaceConnection !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setWorkspaceConnectionId(null);
        }}
      />
    </>
  );
}
