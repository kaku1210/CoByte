import { createLocalizedBridgeError, resolveIosEmbedLocale, type IosEmbedLocale } from "./i18n";
import {
  DEFAULT_WORKBENCH_CONTEXT,
  isSheetDetentLevel,
  isWorkbenchTab,
  type ContextUpdateInboundMessage,
  type InboundBridgeMessage,
  type IosEmbedBootstrapEnv,
  type OutboundBridgeMessage,
  type SheetDetentLevel,
  type WorkbenchCiteMessage,
  type WorkbenchContextState,
  type WorkbenchQuickLookMessage,
} from "./protocol";

export const DEFAULT_BRIDGE_TIMEOUT_MS = 25_000;

export interface BridgeWorkbenchContextState extends WorkbenchContextState {
  readonly locale: IosEmbedLocale;
}

export interface BridgeTransport {
  postMessage(payload: OutboundBridgeMessage): void;
}

interface PendingGatewayRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface RpcHttpRequest {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly bodyBase64?: string | undefined;
}

export interface RpcHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBase64: string;
}

interface WebKitHostWindow {
  webkit?: {
    messageHandlers?: {
      cobyteBridge?: {
        postMessage(payload: unknown): void;
      };
    };
  };
  __COBYTE_IOS_ENV__?: IosEmbedBootstrapEnv;
  __COBYTE_IOS_RECEIVE__?: (message: InboundBridgeMessage) => void;
}

function readBootstrapLocale(
  target: unknown = typeof window !== "undefined" ? window : undefined,
): string | undefined {
  if (!target || typeof target !== "object") return undefined;
  const raw = (target as WebKitHostWindow).__COBYTE_IOS_ENV__?.locale;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function getWebKitTransport(): BridgeTransport | null {
  if (typeof window === "undefined") return null;
  const hostWindow = window as unknown as WebKitHostWindow;
  const handler = hostWindow.webkit?.messageHandlers?.cobyteBridge;
  if (!handler || typeof handler.postMessage !== "function") {
    return null;
  }
  return {
    postMessage(payload) {
      handler.postMessage(payload);
    },
  };
}

function normalizeOptionalString(
  next: string | null | undefined,
  prev: string | undefined,
): string | undefined {
  if (next === undefined) return prev;
  if (next === null) return undefined;
  const trimmed = next.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function applyContextUpdate(
  current: BridgeWorkbenchContextState,
  update: ContextUpdateInboundMessage,
  fallbackLocale?: string,
): BridgeWorkbenchContextState {
  const nextLocale =
    update.locale === undefined
      ? current.locale
      : update.locale === null || update.locale.trim().length === 0
        ? resolveIosEmbedLocale(fallbackLocale)
        : resolveIosEmbedLocale(update.locale);

  return {
    activeTab: isWorkbenchTab(update.activeTab) ? update.activeTab : current.activeTab,
    detentLevel: isSheetDetentLevel(update.detentLevel) ? update.detentLevel : current.detentLevel,
    projectId: normalizeOptionalString(update.projectId, current.projectId),
    projectTitle: normalizeOptionalString(update.projectTitle, current.projectTitle),
    worktreePath: normalizeOptionalString(update.worktreePath, current.worktreePath),
    branch: normalizeOptionalString(update.branch, current.branch),
    threadId: normalizeOptionalString(update.threadId, current.threadId),
    initialFilePath: normalizeOptionalString(update.initialFilePath, current.initialFilePath),
    initialHtmlPayload:
      update.initialHtmlPayload === undefined
        ? current.initialHtmlPayload
        : (update.initialHtmlPayload ?? undefined),
    connectionLabel: normalizeOptionalString(update.connectionLabel, current.connectionLabel),
    isOnline: typeof update.isOnline === "boolean" ? update.isOnline : current.isOnline,
    locale: nextLocale,
  };
}

export class CobyteIosBridge {
  private readonly pending = new Map<string, PendingGatewayRequest>();
  private readonly listeners = new Set<() => void>();
  private readonly timeoutMs: number;
  private transportOverride: BridgeTransport | null;
  private context: BridgeWorkbenchContextState;
  private hasExplicitLocale: boolean;
  private attachedTarget: unknown = undefined;
  private seq = 0;

  constructor(options?: {
    readonly transport?: BridgeTransport | undefined;
    readonly timeoutMs?: number | undefined;
    readonly initialContext?: Partial<WorkbenchContextState> | undefined;
  }) {
    this.transportOverride = options?.transport ?? null;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;
    const explicitInitialLocale = options?.initialContext?.locale;
    this.hasExplicitLocale =
      typeof explicitInitialLocale === "string" && explicitInitialLocale.trim().length > 0;
    const initialLocale = resolveIosEmbedLocale(explicitInitialLocale ?? readBootstrapLocale());
    this.context = {
      ...DEFAULT_WORKBENCH_CONTEXT,
      ...options?.initialContext,
      locale: initialLocale,
    };
  }

  get locale(): IosEmbedLocale {
    return this.context.locale;
  }

  getContext(): BridgeWorkbenchContextState {
    return this.context;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getPendingCount(): number {
    return this.pending.size;
  }

  attachToWindow(target: unknown = typeof window !== "undefined" ? window : undefined): () => void {
    if (!target || typeof target !== "object") {
      return () => {};
    }
    this.attachedTarget = target;
    const hostWindow = target as WebKitHostWindow;
    const envLocale = readBootstrapLocale(target);
    if (!this.hasExplicitLocale && envLocale !== undefined) {
      const resolved = resolveIosEmbedLocale(envLocale);
      if (this.context.locale !== resolved) {
        this.context = { ...this.context, locale: resolved };
        this.emitContextChange();
      }
    }
    const handler = (message: InboundBridgeMessage) => {
      this.receive(message);
    };
    hostWindow.__COBYTE_IOS_RECEIVE__ = handler;
    return () => {
      if (hostWindow.__COBYTE_IOS_RECEIVE__ === handler) {
        delete hostWindow.__COBYTE_IOS_RECEIVE__;
      }
      if (this.attachedTarget === target) {
        this.attachedTarget = undefined;
      }
    };
  }

  private resolveTransport(): BridgeTransport | null {
    return this.transportOverride ?? getWebKitTransport();
  }

  private post(payload: OutboundBridgeMessage): boolean {
    const transport = this.resolveTransport();
    if (!transport) return false;
    transport.postMessage(payload);
    return true;
  }

  notifyReady(): boolean {
    return this.post({ type: "bridge.ready" });
  }

  setDetent(detentLevel: SheetDetentLevel): void {
    if (this.context.detentLevel !== detentLevel) {
      this.context = { ...this.context, detentLevel };
      this.emitContextChange();
    }
    this.post({ type: "workbench.setDetent", detentLevel });
  }

  close(): void {
    this.post({ type: "workbench.close" });
  }

  cite(citation: Omit<WorkbenchCiteMessage, "type">): void {
    this.post({
      type: "workbench.cite",
      filePath: citation.filePath,
      ...(citation.startLine !== undefined ? { startLine: citation.startLine } : {}),
      ...(citation.endLine !== undefined ? { endLine: citation.endLine } : {}),
      ...(citation.snippet !== undefined ? { snippet: citation.snippet } : {}),
    });
  }

  quickLook(payload: Omit<WorkbenchQuickLookMessage, "type">): void {
    this.post({
      type: "workbench.quickLook",
      ...(payload.projectId !== undefined ? { projectId: payload.projectId } : {}),
      ...(payload.worktreePath !== undefined ? { worktreePath: payload.worktreePath } : {}),
      ...(payload.filePath !== undefined ? { filePath: payload.filePath } : {}),
      ...(payload.attachmentId !== undefined ? { attachmentId: payload.attachmentId } : {}),
      fileName: payload.fileName,
      ...(payload.mimeType !== undefined ? { mimeType: payload.mimeType } : {}),
    });
  }

  gatewayOp<T = unknown>(op: string, params: Record<string, unknown> = {}): Promise<T> {
    const transport = this.resolveTransport();
    if (!transport) {
      return Promise.reject(
        createLocalizedBridgeError(
          this.context.locale,
          "iOS native cobyteBridge is not connected in this webview.",
          "当前 WebView 未连接 iOS 原生 cobyteBridge。",
        ),
      );
    }
    this.seq += 1;
    const requestId = `ios-op-${this.seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          createLocalizedBridgeError(
            this.context.locale,
            `Bridge request "${op}" timed out after ${this.timeoutMs}ms.`,
            `桥接请求“${op}”已超时（${this.timeoutMs}ms）。`,
          ),
        );
      }, this.timeoutMs);

      this.pending.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      try {
        transport.postMessage({
          type: "gateway.op",
          requestId,
          op,
          params,
        });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  rpcCall<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.gatewayOp<T>("rpc.call", {
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  rpcHttp(request: RpcHttpRequest): Promise<RpcHttpResponse> {
    return this.gatewayOp<RpcHttpResponse>("rpc.http", {
      method: request.method,
      path: request.path,
      ...(request.query ? { query: request.query } : {}),
      ...(request.headers ? { headers: request.headers } : {}),
      ...(request.bodyBase64 ? { bodyBase64: request.bodyBase64 } : {}),
    });
  }

  receive(message: InboundBridgeMessage): void {
    if (!message || typeof message !== "object") return;
    if (message.type === "context.update") {
      if (message.locale !== undefined) {
        this.hasExplicitLocale =
          typeof message.locale === "string" && message.locale.trim().length > 0;
      }
      const fallbackLocale = readBootstrapLocale(this.attachedTarget);
      this.context = applyContextUpdate(this.context, message, fallbackLocale);
      this.emitContextChange();
      return;
    }
    if (message.type === "bridge.reply") {
      const pending = this.pending.get(message.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.requestId);
      if (message.ok) {
        pending.resolve(message.result);
      } else {
        pending.reject(
          message.error
            ? new Error(message.error)
            : createLocalizedBridgeError(
                this.context.locale,
                "Remote gateway operation failed.",
                "远程网关操作失败。",
              ),
        );
      }
    }
  }

  dispose(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(
        createLocalizedBridgeError(this.context.locale, "Bridge disposed.", "桥接已释放。"),
      );
    }
    this.pending.clear();
  }

  private emitContextChange(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const sharedIosBridge = new CobyteIosBridge();
