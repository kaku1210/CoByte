import type {
  DesktopRelayCard,
  DesktopRelayConnectionSummary,
  DesktopRelayShellSnapshot,
  DesktopRelayThreadSnapshot,
} from "@cobyte/contracts";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  LayersIcon,
  MessageSquarePlusIcon,
  PowerOffIcon,
  RadioIcon,
  RefreshCwIcon,
  SendIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useState } from "react";

import { randomUUID } from "~/lib/utils";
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
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

function readErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

function QuestionCard({
  card,
  disabled,
  onSubmit,
}: {
  readonly card: DesktopRelayCard;
  readonly disabled: boolean;
  readonly onSubmit: (requestId: string, answers: Record<string, string>) => void;
}) {
  const gt = useGT();
  const questions = card.questions ?? [];
  const [answers, setAnswers] = useState<Record<string, string>>({});

  const allAnswered =
    questions.length > 0 &&
    questions.every((question) => (answers[question.id] ?? "").trim().length > 0);

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
      <div className="font-medium text-foreground">{card.text}</div>
      {questions.map((question) => (
        <div key={question.id} className="flex flex-col gap-1.5">
          <span className="text-muted-foreground">{question.text}</span>
          {question.options.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {question.options.map((option) => (
                <Button
                  key={option}
                  type="button"
                  size="xs"
                  variant={answers[question.id] === option ? "default" : "outline"}
                  disabled={disabled}
                  onClick={() =>
                    setAnswers((prev) => ({
                      ...prev,
                      [question.id]: option,
                    }))
                  }
                >
                  {option}
                </Button>
              ))}
            </div>
          ) : null}
          <Input
            size="sm"
            value={answers[question.id] ?? ""}
            onChange={(event) =>
              setAnswers((prev) => ({
                ...prev,
                [question.id]: event.target.value,
              }))
            }
            placeholder={gt("Type your answer…")}
            disabled={disabled}
          />
        </div>
      ))}
      <div className="flex justify-end">
        <Button
          type="button"
          size="xs"
          variant="default"
          disabled={disabled || !allAnswered}
          onClick={() => onSubmit(card.id, answers)}
        >
          {gt("Submit answer")}
        </Button>
      </div>
    </div>
  );
}

export function CoByteRelayWorkspaceDialog({
  connection,
  open,
  onOpenChange,
}: {
  readonly connection: DesktopRelayConnectionSummary | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const relayConnector = window.desktopBridge?.relayConnector;
  const connectionId = connection?.connectionId ?? null;
  const isReadOnly = connection?.access === "read";

  const [shellState, setShellState] = useState<{
    readonly key: string;
    readonly shell: DesktopRelayShellSnapshot | null;
    readonly error: string | null;
  } | null>(null);
  const [selectedProjectByConnection, setSelectedProjectByConnection] = useState<
    Record<string, string>
  >({});
  const [selectedThreadByConnection, setSelectedThreadByConnection] = useState<
    Record<string, string>
  >({});
  const [threadState, setThreadState] = useState<{
    readonly key: string;
    readonly thread: DesktopRelayThreadSnapshot | null;
    readonly error: string | null;
  } | null>(null);
  const [draftsByThread, setDraftsByThread] = useState<
    Record<string, { readonly text: string; readonly commandId: string }>
  >({});
  const [createFormsByConnection, setCreateFormsByConnection] = useState<
    Record<string, { readonly open: boolean; readonly title: string; readonly commandId: string }>
  >({});
  const [refreshingShell, setRefreshingShell] = useState(false);
  const [refreshingThread, setRefreshingThread] = useState(false);
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  const [tiersExpanded, setTiersExpanded] = useState(false);
  const [busyHostApprovalId, setBusyHostApprovalId] = useState<string | null>(null);
  const [actionErrorState, setActionErrorState] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);

  const shellKey = open && connectionId ? connectionId : null;
  const shell = shellKey !== null && shellState?.key === shellKey ? shellState.shell : null;
  const selectedProjectId =
    connectionId !== null ? (selectedProjectByConnection[connectionId] ?? "all") : "all";
  const selectedThreadId =
    connectionId !== null ? (selectedThreadByConnection[connectionId] ?? null) : null;
  const effectiveThreadId =
    selectedThreadId && (shell?.threads.some((item) => item.id === selectedThreadId) ?? true)
      ? selectedThreadId
      : (shell?.threads[0]?.id ?? null);
  const threadKey =
    open && connectionId && effectiveThreadId ? `${connectionId}:${effectiveThreadId}` : null;
  const thread = threadKey !== null && threadState?.key === threadKey ? threadState.thread : null;
  const activeDraft = threadKey !== null ? (draftsByThread[threadKey] ?? null) : null;
  const draft = activeDraft?.text ?? "";
  const activeCreateForm =
    connectionId !== null ? (createFormsByConnection[connectionId] ?? null) : null;
  const creatingThread = activeCreateForm?.open === true;
  const newThreadTitle = activeCreateForm?.title ?? "";
  const activeScopeKey = threadKey ?? shellKey;
  const sending = activeScopeKey !== null && sendingKey === activeScopeKey;
  const actionError =
    actionErrorState !== null &&
    (actionErrorState.key === threadKey || actionErrorState.key === shellKey)
      ? actionErrorState.message
      : null;
  const loadingShell = refreshingShell || (shellKey !== null && shellState?.key !== shellKey);
  const loadingThread = refreshingThread || (threadKey !== null && threadState?.key !== threadKey);
  const errorMessage =
    actionError ??
    (shellKey !== null && shellState?.key === shellKey ? shellState.error : null) ??
    (threadKey !== null && threadState?.key === threadKey ? threadState.error : null);

  const setDraftForCurrentThread = (nextText: string) => {
    if (!threadKey) return;
    setDraftsByThread((prev) => {
      const existing = prev[threadKey];
      return {
        ...prev,
        [threadKey]: {
          text: nextText,
          commandId: existing?.commandId ?? randomUUID(),
        },
      };
    });
  };

  const toggleCreateForm = () => {
    if (!connectionId) return;
    setCreateFormsByConnection((prev) => {
      const existing = prev[connectionId];
      const nextOpen = !(existing?.open === true);
      return {
        ...prev,
        [connectionId]: {
          open: nextOpen,
          title: nextOpen ? (existing?.title ?? "") : "",
          commandId: nextOpen ? (existing?.commandId ?? randomUUID()) : randomUUID(),
        },
      };
    });
  };

  const setNewThreadTitleForConnection = (nextTitle: string) => {
    if (!connectionId) return;
    setCreateFormsByConnection((prev) => {
      const existing = prev[connectionId];
      return {
        ...prev,
        [connectionId]: {
          open: true,
          title: nextTitle,
          commandId: existing?.commandId ?? randomUUID(),
        },
      };
    });
  };

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Synchronize initial shell snapshot with the main-process relay connector when the dialog opens.
  useEffect(() => {
    if (!shellKey || !connectionId || !relayConnector) return;
    let active = true;
    void relayConnector
      .syncShell({ connectionId, force: true })
      .then((nextShell) => {
        if (!active) return;
        setShellState({ key: shellKey, shell: nextShell, error: null });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setShellState({
          key: shellKey,
          shell: null,
          error: readErrorMessage(error, gt("Could not load remote threads.")),
        });
      });

    return () => {
      active = false;
      void relayConnector.stopThreadStream({ connectionId }).catch(() => undefined);
    };
  }, [shellKey, connectionId, relayConnector, gt]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Subscribe to live IPC shell and thread updates pushed by the main-process relay connector.
  useEffect(() => {
    if (!shellKey || !connectionId || !relayConnector) return;
    return relayConnector.onEvent((event) => {
      if (event.type === "shell-updated" && event.connectionId === connectionId) {
        setShellState({ key: shellKey, shell: event.shell, error: null });
      } else if (
        event.type === "thread-updated" &&
        event.connectionId === connectionId &&
        event.threadId === effectiveThreadId &&
        threadKey !== null
      ) {
        setThreadState({ key: threadKey, thread: event.thread, error: null });
      }
    });
  }, [shellKey, threadKey, connectionId, relayConnector, effectiveThreadId]);

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- Fetch the selected remote thread history whenever selection changes.
  useEffect(() => {
    if (!threadKey || !connectionId || !effectiveThreadId || !relayConnector) return;
    let active = true;
    void relayConnector
      .syncThread({ connectionId, threadId: effectiveThreadId, force: true })
      .then((nextThread) => {
        if (!active) return;
        setThreadState({ key: threadKey, thread: nextThread, error: null });
        if (nextThread.running) {
          void relayConnector
            .startThreadStream({ connectionId, threadId: effectiveThreadId })
            .catch(() => undefined);
        } else {
          void relayConnector.stopThreadStream({ connectionId }).catch(() => undefined);
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        setThreadState({
          key: threadKey,
          thread: null,
          error: readErrorMessage(error, gt("Could not load remote conversation.")),
        });
      });

    return () => {
      active = false;
    };
  }, [threadKey, connectionId, effectiveThreadId, relayConnector, gt]);

  const handleRefresh = async () => {
    if (!shellKey || !connectionId || !relayConnector) return;
    const targetShellKey = shellKey;
    const targetThreadKey = threadKey;
    const targetThreadId = effectiveThreadId;
    setActionErrorState(null);
    setRefreshingShell(true);
    const shellResult = await relayConnector
      .syncShell({ connectionId, force: true })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setRefreshingShell(false);
    if (!shellResult.ok) {
      setActionErrorState({
        key: targetShellKey,
        message: readErrorMessage(shellResult.error, gt("Could not refresh remote host.")),
      });
      return;
    }
    setShellState({ key: targetShellKey, shell: shellResult.value, error: null });
    if (targetThreadId && targetThreadKey) {
      setRefreshingThread(true);
      const threadResult = await relayConnector
        .syncThread({ connectionId, threadId: targetThreadId, force: true })
        .then((value) => ({ ok: true as const, value }))
        .catch((error: unknown) => ({ ok: false as const, error }));
      setRefreshingThread(false);
      if (threadResult.ok) {
        setThreadState({ key: targetThreadKey, thread: threadResult.value, error: null });
      } else {
        setActionErrorState({
          key: targetThreadKey,
          message: readErrorMessage(threadResult.error, gt("Could not load remote conversation.")),
        });
      }
    }
  };

  const handleLoadOlder = async () => {
    if (
      !threadKey ||
      !connectionId ||
      !effectiveThreadId ||
      !thread?.historyCursor ||
      !relayConnector
    ) {
      return;
    }
    const targetThreadKey = threadKey;
    setRefreshingThread(true);
    setActionErrorState(null);
    const result = await relayConnector
      .syncThread({
        connectionId,
        threadId: effectiveThreadId,
        historyCursor: thread.historyCursor,
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setRefreshingThread(false);
    if (result.ok) {
      setThreadState({ key: targetThreadKey, thread: result.value, error: null });
    } else {
      setActionErrorState({
        key: targetThreadKey,
        message: readErrorMessage(result.error, gt("Could not load older messages.")),
      });
    }
  };

  const handleSendMessage = async () => {
    const trimmed = draft.trim();
    if (
      !threadKey ||
      !connectionId ||
      !effectiveThreadId ||
      !trimmed ||
      !relayConnector ||
      isReadOnly
    ) {
      return;
    }
    const targetConnectionId = connectionId;
    const targetThreadId = effectiveThreadId;
    const targetThreadKey = threadKey;
    const commandId = activeDraft?.commandId ?? randomUUID();
    setDraftsByThread((prev) => ({
      ...prev,
      [targetThreadKey]: { text: prev[targetThreadKey]?.text ?? draft, commandId },
    }));
    setSendingKey(targetThreadKey);
    setActionErrorState(null);
    const result = await relayConnector
      .sendMessage({
        connectionId: targetConnectionId,
        threadId: targetThreadId,
        text: trimmed,
        commandId,
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setSendingKey((current) => (current === targetThreadKey ? null : current));
    if (!result.ok) {
      setActionErrorState({
        key: targetThreadKey,
        message: readErrorMessage(result.error, gt("Could not send message.")),
      });
      return;
    }
    setDraftsByThread((prev) => {
      if (prev[targetThreadKey]?.commandId !== commandId) return prev;
      const next = { ...prev };
      delete next[targetThreadKey];
      return next;
    });
    if (result.value.queued) {
      return;
    }
    const refreshed = await relayConnector
      .syncThread({ connectionId: targetConnectionId, threadId: targetThreadId, force: true })
      .catch(() => null);
    if (refreshed) {
      setThreadState({ key: targetThreadKey, thread: refreshed, error: null });
      if (refreshed.running) {
        void relayConnector
          .startThreadStream({ connectionId: targetConnectionId, threadId: targetThreadId })
          .catch(() => undefined);
      }
    }
  };

  const handleCreateThread = async () => {
    if (!shellKey || !connectionId || !relayConnector || isReadOnly) return;
    const projectId =
      selectedProjectId !== "all" ? selectedProjectId : (shell?.projects[0]?.id ?? null);
    if (!projectId) return;
    const targetConnectionId = connectionId;
    const targetShellKey = shellKey;
    const commandId = activeCreateForm?.commandId ?? randomUUID();
    const title = newThreadTitle.trim();
    setSendingKey(targetShellKey);
    setActionErrorState(null);
    const result = await relayConnector
      .createThread({
        connectionId: targetConnectionId,
        projectId,
        commandId,
        ...(title.length > 0 ? { title } : {}),
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setSendingKey((current) => (current === targetShellKey ? null : current));
    if (!result.ok) {
      setActionErrorState({
        key: targetShellKey,
        message: readErrorMessage(result.error, gt("Could not create remote thread.")),
      });
      return;
    }
    setCreateFormsByConnection((prev) => {
      if (prev[targetConnectionId]?.commandId !== commandId) return prev;
      const next = { ...prev };
      delete next[targetConnectionId];
      return next;
    });
    if (result.value.queued) {
      return;
    }
    const nextShell = await relayConnector
      .syncShell({ connectionId: targetConnectionId, force: true })
      .catch(() => null);
    if (nextShell) setShellState({ key: targetShellKey, shell: nextShell, error: null });
    setSelectedThreadByConnection((prev) => ({
      ...prev,
      [targetConnectionId]: result.value.threadId,
    }));
  };

  const handleApproval = async (requestId: string, decision: "allow" | "deny") => {
    if (!threadKey || !connectionId || !effectiveThreadId || !relayConnector || isReadOnly) return;
    const targetConnectionId = connectionId;
    const targetThreadId = effectiveThreadId;
    const targetThreadKey = threadKey;
    setSendingKey(targetThreadKey);
    setActionErrorState(null);
    const result = await relayConnector
      .respondApproval({
        connectionId: targetConnectionId,
        threadId: targetThreadId,
        requestId,
        decision,
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setSendingKey((current) => (current === targetThreadKey ? null : current));
    if (!result.ok) {
      setActionErrorState({
        key: targetThreadKey,
        message: readErrorMessage(result.error, gt("Could not submit approval decision.")),
      });
      return;
    }
    if (result.value.queued) return;
    const nextThread = await relayConnector
      .syncThread({ connectionId: targetConnectionId, threadId: targetThreadId, force: true })
      .catch(() => null);
    if (nextThread) setThreadState({ key: targetThreadKey, thread: nextThread, error: null });
  };

  const handleQuestion = async (requestId: string, answers: Record<string, string>) => {
    if (!threadKey || !connectionId || !effectiveThreadId || !relayConnector || isReadOnly) return;
    const targetConnectionId = connectionId;
    const targetThreadId = effectiveThreadId;
    const targetThreadKey = threadKey;
    setSendingKey(targetThreadKey);
    setActionErrorState(null);
    const result = await relayConnector
      .respondQuestion({
        connectionId: targetConnectionId,
        threadId: targetThreadId,
        requestId,
        answers,
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setSendingKey((current) => (current === targetThreadKey ? null : current));
    if (!result.ok) {
      setActionErrorState({
        key: targetThreadKey,
        message: readErrorMessage(result.error, gt("Could not submit answer.")),
      });
      return;
    }
    if (result.value.queued) return;
    const nextThread = await relayConnector
      .syncThread({ connectionId: targetConnectionId, threadId: targetThreadId, force: true })
      .catch(() => null);
    if (nextThread) setThreadState({ key: targetThreadKey, thread: nextThread, error: null });
  };

  const handleToggleCoordinator = async (enabled: boolean) => {
    if (!threadKey || !connectionId || !effectiveThreadId || !relayConnector || isReadOnly) return;
    const targetConnectionId = connectionId;
    const targetThreadId = effectiveThreadId;
    const targetThreadKey = threadKey;
    setSendingKey(targetThreadKey);
    setActionErrorState(null);
    const result = await relayConnector
      .setCoordinator({
        connectionId: targetConnectionId,
        threadId: targetThreadId,
        enabled,
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setSendingKey((current) => (current === targetThreadKey ? null : current));
    if (!result.ok) {
      setActionErrorState({
        key: targetThreadKey,
        message: readErrorMessage(
          result.error,
          gt("Could not update collaboration mode on remote host."),
        ),
      });
      return;
    }
    if (result.value.queued) return;
    const [nextShell, nextThread] = await Promise.all([
      relayConnector.syncShell({ connectionId: targetConnectionId, force: true }).catch(() => null),
      relayConnector
        .syncThread({ connectionId: targetConnectionId, threadId: targetThreadId, force: true })
        .catch(() => null),
    ]);
    if (nextShell && shellKey) setShellState({ key: shellKey, shell: nextShell, error: null });
    if (nextThread) setThreadState({ key: targetThreadKey, thread: nextThread, error: null });
  };

  const handleResolveHostApproval = async (requestId: string, decision: "approve" | "reject") => {
    if (!connectionId || !relayConnector || isReadOnly) return;
    const targetConnectionId = connectionId;
    setBusyHostApprovalId(requestId);
    setActionErrorState(null);
    const result = await relayConnector
      .respondHostApproval({
        connectionId: targetConnectionId,
        requestId,
        decision,
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    setBusyHostApprovalId((current) => (current === requestId ? null : current));
    if (!result.ok) {
      setActionErrorState({
        key: shellKey ?? targetConnectionId,
        message: readErrorMessage(result.error, gt("Could not resolve remote host approval.")),
      });
      return;
    }
    if (result.value.queued) return;
    const nextShell = await relayConnector
      .syncShell({ connectionId: targetConnectionId, force: true })
      .catch(() => null);
    if (nextShell && shellKey) setShellState({ key: shellKey, shell: nextShell, error: null });
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSendMessage();
    }
  };

  const projects = shell?.projects ?? [];
  const allThreads = shell?.threads ?? [];
  const visibleThreads =
    selectedProjectId === "all"
      ? allThreads
      : allThreads.filter((item) => item.projectId === selectedProjectId);
  const selectedThreadMeta = allThreads.find((item) => item.id === effectiveThreadId) ?? null;
  const activeModel = thread?.model ?? selectedThreadMeta?.model ?? null;
  const activeCoordinator = thread?.coordinator ?? selectedThreadMeta?.coordinator ?? null;
  const pendingHostApprovals = (shell?.hostApprovals ?? []).filter(
    (item) => item.status === "pending",
  );
  const hostDefaultModel = shell?.hostDefaults?.defaultModel ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-h-[85dvh] sm:max-w-4xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div className="min-w-0">
              <DialogTitle>
                <span className="flex flex-wrap items-center gap-2">
                  <span className="truncate">{connection?.label ?? gt("Remote CoByte Host")}</span>
                  <Badge size="sm" variant="success">
                    <ShieldCheckIcon className="size-3" />
                    <T>E2EE</T>
                  </Badge>
                  {connection?.access ? (
                    <Badge size="sm" variant="outline">
                      {connection.access === "read" ? gt("Read only") : gt("Conversation")}
                    </Badge>
                  ) : null}
                </span>
              </DialogTitle>
              <DialogDescription>
                <span className="flex flex-wrap items-center gap-2 font-mono text-xs">
                  <span className="truncate">{connection?.endpointOrigin ?? ""}</span>
                  {hostDefaultModel ? (
                    <span className="text-2xs text-muted-foreground">
                      {gt("Default: {provider} · {model}", {
                        provider: hostDefaultModel.providerLabel,
                        model: hostDefaultModel.model,
                      })}
                    </span>
                  ) : null}
                </span>
              </DialogDescription>
            </div>
            <Button
              size="xs"
              variant="outline"
              disabled={loadingShell || loadingThread}
              onClick={() => void handleRefresh()}
            >
              <RefreshCwIcon className="size-3" />
              {gt("Refresh")}
            </Button>
          </div>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {errorMessage ? (
              <p role="alert" className="text-xs text-destructive">
                {errorMessage}
              </p>
            ) : null}
            {pendingHostApprovals.length > 0 ? (
              <div
                data-testid="relay-host-approvals"
                className="flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 p-2.5 text-xs"
              >
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <ShieldAlertIcon className="size-3.5 text-warning" />
                  <span>
                    {gt("{count} pending host approval(s) on {host}", {
                      count: pendingHostApprovals.length,
                      host: connection?.label ?? gt("remote host"),
                    })}
                  </span>
                </div>
                {pendingHostApprovals.map((item) => {
                  const approvalBusy = busyHostApprovalId === item.requestId;
                  return (
                    <div
                      key={item.requestId}
                      data-relay-host-approval-id={item.requestId}
                      className="flex flex-col gap-1.5 rounded-md border border-warning/30 bg-background/85 p-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge size="sm" variant="warning">
                            {item.kind}
                          </Badge>
                          <span className="font-medium text-foreground">{item.summary}</span>
                        </div>
                        {!isReadOnly ? (
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={approvalBusy}
                              onClick={() =>
                                void handleResolveHostApproval(item.requestId, "reject")
                              }
                            >
                              {gt("Reject")}
                            </Button>
                            <Button
                              size="xs"
                              variant="default"
                              disabled={approvalBusy}
                              onClick={() =>
                                void handleResolveHostApproval(item.requestId, "approve")
                              }
                            >
                              <CheckIcon className="size-3" />
                              {gt("Approve & Apply")}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                      <div className="font-mono text-2xs text-muted-foreground">
                        {`${item.pluginId} · ${item.reasons.join(", ")}`}
                      </div>
                      <pre className="max-h-24 overflow-auto rounded bg-muted/40 p-1.5 font-mono text-3xs text-foreground">
                        {JSON.stringify(item.diffPreview, null, 2)}
                      </pre>
                    </div>
                  );
                })}
              </div>
            ) : null}
            <div className="grid min-h-[26rem] gap-3 sm:grid-cols-[15rem_minmax(0,1fr)]">
              <div className="flex min-h-0 flex-col gap-2 rounded-lg border border-border/70 p-2.5">
                <div className="flex items-center justify-between gap-1.5">
                  <Select
                    value={selectedProjectId}
                    onValueChange={(value) => {
                      if (typeof value === "string" && connectionId) {
                        setSelectedProjectByConnection((prev) => ({
                          ...prev,
                          [connectionId]: value,
                        }));
                      }
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="min-w-0 flex-1"
                      aria-label={gt("Filter by project")}
                    >
                      <SelectValue>
                        {selectedProjectId === "all"
                          ? gt("All projects")
                          : (projects.find((project) => project.id === selectedProjectId)?.title ??
                            gt("All projects"))}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem hideIndicator value="all">
                        {gt("All projects")}
                      </SelectItem>
                      {projects.map((project) => (
                        <SelectItem hideIndicator key={project.id} value={project.id}>
                          {project.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {!isReadOnly && projects.length > 0 ? (
                    <Button
                      size="icon-xs"
                      variant="outline"
                      aria-label={gt("New remote thread")}
                      onClick={toggleCreateForm}
                    >
                      <MessageSquarePlusIcon className="size-3.5" />
                    </Button>
                  ) : null}
                </div>
                {creatingThread ? (
                  <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-muted/20 p-2">
                    <Input
                      size="sm"
                      value={newThreadTitle}
                      onChange={(event) => setNewThreadTitleForConnection(event.target.value)}
                      placeholder={gt("Thread title (optional)")}
                      disabled={sending}
                    />
                    <div className="flex justify-end gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={sending}
                        onClick={toggleCreateForm}
                      >
                        <T>Cancel</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="default"
                        disabled={sending}
                        onClick={() => void handleCreateThread()}
                      >
                        {gt("Create")}
                      </Button>
                    </div>
                  </div>
                ) : null}
                <ScrollArea className="max-h-[22rem] flex-1">
                  <div className="flex flex-col gap-1">
                    {visibleThreads.length === 0 ? (
                      <p className="px-2 py-4 text-xs text-muted-foreground">
                        {loadingShell ? gt("Loading threads…") : gt("No remote threads yet.")}
                      </p>
                    ) : (
                      visibleThreads.map((item) => {
                        const active = item.id === effectiveThreadId;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className={
                              active
                                ? "flex items-center justify-between gap-2 rounded-md border border-primary/40 bg-primary/10 px-2.5 py-2 text-left text-xs font-medium text-foreground"
                                : "flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground"
                            }
                            onClick={() => {
                              setActionErrorState(null);
                              if (connectionId) {
                                setSelectedThreadByConnection((prev) => ({
                                  ...prev,
                                  [connectionId]: item.id,
                                }));
                              }
                            }}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="truncate">{item.title || item.id}</div>
                              {item.model || item.coordinator?.enabled ? (
                                <div className="mt-0.5 flex flex-wrap items-center gap-1 font-mono text-3xs text-muted-foreground">
                                  {item.model ? (
                                    <span className="truncate">
                                      {`${item.model.providerLabel} · ${item.model.model}`}
                                    </span>
                                  ) : null}
                                  {item.coordinator?.enabled ? (
                                    <span className="rounded bg-warning/20 px-1 py-0.5 text-warning">
                                      {gt("Collab: {strategy}", {
                                        strategy: item.coordinator.strategy,
                                      })}
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                            {item.running ? (
                              <span
                                role="status"
                                aria-label={gt("Running")}
                                className="size-2 shrink-0 rounded-full bg-success"
                              />
                            ) : null}
                          </button>
                        );
                      })
                    )}
                  </div>
                </ScrollArea>
              </div>

              <div className="flex min-h-0 flex-col gap-2 rounded-lg border border-border/70 p-3">
                <div className="flex flex-col gap-1.5 border-b border-border/60 pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-xs font-medium text-foreground">
                      {selectedThreadMeta?.title ?? gt("Select a remote thread")}
                    </span>
                    <div className="flex items-center gap-2">
                      {connection?.streamingThreadId &&
                      connection.streamingThreadId === effectiveThreadId ? (
                        <Badge size="sm" variant="info">
                          <RadioIcon className="size-3" />
                          {gt("Live stream")}
                        </Badge>
                      ) : null}
                      {thread?.historyCursor ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={loadingThread}
                          onClick={() => void handleLoadOlder()}
                        >
                          {gt("Load older")}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  {activeModel || activeCoordinator ? (
                    <div
                      data-testid="relay-thread-runtime-status"
                      className="flex flex-col gap-1.5 rounded-md border border-border/60 bg-muted/20 px-2 py-1.5 text-2xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {activeModel ? (
                            <Badge size="sm" variant="outline">
                              <span className="font-mono">
                                {activeModel.reasoningEffort
                                  ? `${activeModel.providerLabel} · ${activeModel.model} (${activeModel.reasoningEffort})`
                                  : `${activeModel.providerLabel} · ${activeModel.model}`}
                              </span>
                            </Badge>
                          ) : null}
                          {activeCoordinator ? (
                            <Badge
                              size="sm"
                              variant={activeCoordinator.enabled ? "warning" : "secondary"}
                            >
                              <LayersIcon className="size-3" />
                              {activeCoordinator.enabled
                                ? gt("Collaboration ON · {strategy}", {
                                    strategy: activeCoordinator.strategy,
                                  })
                                : gt("Single model (Collaboration OFF)")}
                            </Badge>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1">
                          {activeCoordinator?.tiers && activeCoordinator.tiers.length > 0 ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => setTiersExpanded((prev) => !prev)}
                            >
                              {tiersExpanded ? (
                                <ChevronUpIcon className="size-3" />
                              ) : (
                                <ChevronDownIcon className="size-3" />
                              )}
                              {gt("Tiers")}
                            </Button>
                          ) : null}
                          {activeCoordinator?.enabled && !isReadOnly ? (
                            <Button
                              size="xs"
                              variant="destructive-outline"
                              disabled={sending}
                              onClick={() => void handleToggleCoordinator(false)}
                            >
                              <PowerOffIcon className="size-3" />
                              {gt("Turn off collaboration")}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      {tiersExpanded && activeCoordinator?.tiers ? (
                        <div className="grid gap-1 border-t border-border/50 pt-1.5 sm:grid-cols-2">
                          {activeCoordinator.tiers.map((tier) => (
                            <div
                              key={tier.tier}
                              className="flex items-center justify-between gap-2 rounded bg-background/70 px-1.5 py-1 font-mono text-3xs"
                            >
                              <span className="uppercase text-muted-foreground">{tier.tier}</span>
                              <span className="truncate text-foreground">
                                {`${tier.providerLabel} · ${tier.model}`}
                              </span>
                            </div>
                          ))}
                          {activeCoordinator.planReview || activeCoordinator.deliveryReview ? (
                            <div className="sm:col-span-2 text-3xs text-muted-foreground">
                              {gt("AI Review · Plan: {plan} · Delivery: {delivery}", {
                                plan: activeCoordinator.planReview ?? "off",
                                delivery: activeCoordinator.deliveryReview ?? "off",
                              })}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <ScrollArea className="max-h-[18rem] flex-1">
                  <div className="flex flex-col gap-2 pr-2">
                    {!effectiveThreadId ? (
                      <p className="py-8 text-center text-xs text-muted-foreground">
                        {gt("Choose a thread on the left to inspect or send encrypted messages.")}
                      </p>
                    ) : loadingThread && !thread ? (
                      <p className="py-8 text-center text-xs text-muted-foreground">
                        {gt("Loading encrypted messages…")}
                      </p>
                    ) : thread && thread.messages.length === 0 ? (
                      <p className="py-8 text-center text-xs text-muted-foreground">
                        {gt("No messages in this thread yet.")}
                      </p>
                    ) : (
                      thread?.messages.map((message) => (
                        <div
                          key={message.id}
                          className={
                            message.role === "user"
                              ? "ml-8 rounded-lg border border-primary/25 bg-primary/8 px-3 py-2 text-xs text-foreground"
                              : "mr-4 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs text-foreground"
                          }
                        >
                          <div className="mb-1 text-2xs font-medium uppercase text-muted-foreground">
                            {message.role === "user" ? gt("You") : message.role}
                          </div>
                          <p className="whitespace-pre-wrap break-words">{message.text}</p>
                          {message.attachments && message.attachments.length > 0 ? (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {message.attachments.map((attachment) => (
                                <Badge key={attachment.id} size="sm" variant="outline">
                                  {attachment.name ?? attachment.mimeType}
                                </Badge>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      ))
                    )}

                    {thread?.cards.map((card) =>
                      card.kind === "approval" ? (
                        <div
                          key={card.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/8 p-3 text-xs"
                        >
                          <span className="min-w-0 flex-1 text-foreground">{card.text}</span>
                          {!isReadOnly ? (
                            <div className="flex items-center gap-1.5">
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={sending}
                                onClick={() => void handleApproval(card.id, "deny")}
                              >
                                {gt("Deny")}
                              </Button>
                              <Button
                                size="xs"
                                variant="default"
                                disabled={sending}
                                onClick={() => void handleApproval(card.id, "allow")}
                              >
                                {gt("Allow")}
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <QuestionCard
                          key={card.id}
                          card={card}
                          disabled={sending || isReadOnly}
                          onSubmit={(requestId, answers) => void handleQuestion(requestId, answers)}
                        />
                      ),
                    )}
                  </div>
                </ScrollArea>

                {effectiveThreadId ? (
                  isReadOnly ? (
                    <p className="text-xs text-muted-foreground">
                      {gt(
                        "This pairing has read-only access. Re-pair with Conversation access to send messages.",
                      )}
                    </p>
                  ) : (
                    <div className="flex items-end gap-2 pt-1">
                      <Textarea
                        size="sm"
                        rows={2}
                        value={draft}
                        onChange={(event) => setDraftForCurrentThread(event.target.value)}
                        onKeyDown={handleComposerKeyDown}
                        placeholder={gt("Send an E2EE message to this remote CoByte host…")}
                        disabled={sending || connection?.phase !== "connected"}
                      />
                      <Button
                        size="sm"
                        variant="default"
                        disabled={
                          sending || connection?.phase !== "connected" || draft.trim().length === 0
                        }
                        onClick={() => void handleSendMessage()}
                      >
                        <SendIcon className="size-3.5" />
                        {gt("Send")}
                      </Button>
                    </div>
                  )
                ) : null}
              </div>
            </div>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
