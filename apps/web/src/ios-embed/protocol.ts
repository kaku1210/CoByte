export type WorkbenchTab =
  | "gitDiff"
  | "terminal"
  | "files"
  | "pullRequests"
  | "browserPreview"
  | "controlCenter"
  | "serverSettings"
  | "htmlArtifact";

export type WorkbenchTabId = WorkbenchTab;

export type SheetDetentLevel = "peek" | "half" | "large";

export interface IosEmbedBootstrapEnv {
  readonly platform?: string | undefined;
  readonly version?: string | undefined;
  readonly locale?: string | undefined;
}

export interface WorkbenchContextState {
  readonly activeTab: WorkbenchTab;
  readonly detentLevel: SheetDetentLevel;
  readonly projectId?: string | undefined;
  readonly projectTitle?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly branch?: string | undefined;
  readonly threadId?: string | undefined;
  readonly initialFilePath?: string | undefined;
  readonly initialHtmlPayload?: string | undefined;
  readonly connectionLabel?: string | undefined;
  readonly isOnline: boolean;
  readonly locale?: string | undefined;
}

export interface BridgeReadyMessage {
  readonly type: "bridge.ready";
}

export interface GatewayOpMessage {
  readonly type: "gateway.op";
  readonly requestId: string;
  readonly op: string;
  readonly params: Record<string, unknown>;
}

export interface WorkbenchCiteMessage {
  readonly type: "workbench.cite";
  readonly filePath: string;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly snippet?: string | undefined;
}

export interface WorkbenchQuickLookMessage {
  readonly type: "workbench.quickLook";
  readonly projectId?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly filePath?: string | undefined;
  readonly attachmentId?: string | undefined;
  readonly fileName: string;
  readonly mimeType?: string | undefined;
}

export interface WorkbenchSetDetentMessage {
  readonly type: "workbench.setDetent";
  readonly detentLevel: SheetDetentLevel;
}

export interface WorkbenchCloseMessage {
  readonly type: "workbench.close";
}

export type OutboundBridgeMessage =
  | BridgeReadyMessage
  | GatewayOpMessage
  | WorkbenchCiteMessage
  | WorkbenchQuickLookMessage
  | WorkbenchSetDetentMessage
  | WorkbenchCloseMessage;

export interface ContextUpdateInboundMessage {
  readonly type: "context.update";
  readonly activeTab?: WorkbenchTab | undefined;
  readonly detentLevel?: SheetDetentLevel | undefined;
  readonly projectId?: string | null | undefined;
  readonly projectTitle?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly branch?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly initialFilePath?: string | null | undefined;
  readonly initialHtmlPayload?: string | null | undefined;
  readonly connectionLabel?: string | null | undefined;
  readonly isOnline?: boolean | undefined;
  readonly locale?: string | null | undefined;
}

export type ContextUpdatePayload = ContextUpdateInboundMessage;

export interface BridgeReplyInboundMessage {
  readonly type: "bridge.reply";
  readonly requestId: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string | undefined;
}

export type InboundBridgeMessage = ContextUpdateInboundMessage | BridgeReplyInboundMessage;

export const DEFAULT_WORKBENCH_CONTEXT: WorkbenchContextState = {
  activeTab: "gitDiff",
  detentLevel: "half",
  isOnline: true,
};

const VALID_TABS: ReadonlySet<string> = new Set<WorkbenchTab>([
  "gitDiff",
  "terminal",
  "files",
  "pullRequests",
  "browserPreview",
  "controlCenter",
  "serverSettings",
  "htmlArtifact",
]);

const VALID_DETENTS: ReadonlySet<string> = new Set<SheetDetentLevel>(["peek", "half", "large"]);

export function isWorkbenchTab(value: unknown): value is WorkbenchTab {
  return typeof value === "string" && VALID_TABS.has(value);
}

export function isSheetDetentLevel(value: unknown): value is SheetDetentLevel {
  return typeof value === "string" && VALID_DETENTS.has(value);
}

/** Formats a line or line-range mention matching `CoByteWorkbenchCitation.formattedMention`. */
export function formatCitationMention(
  filePath: string,
  startLine?: number,
  endLine?: number,
): string {
  const normalizedStart =
    typeof startLine === "number" && Number.isInteger(startLine) && startLine > 0
      ? startLine
      : undefined;
  const normalizedEnd =
    typeof endLine === "number" && Number.isInteger(endLine) && endLine > 0 ? endLine : undefined;
  if (normalizedStart !== undefined && normalizedEnd !== undefined) {
    const low = Math.min(normalizedStart, normalizedEnd);
    const high = Math.max(normalizedStart, normalizedEnd);
    return high > low ? `@${filePath}:L${low}-L${high}` : `@${filePath}:L${low}`;
  }
  if (normalizedStart !== undefined) {
    return `@${filePath}:L${normalizedStart}`;
  }
  return `@${filePath}`;
}

export interface QuickLookDescriptor {
  readonly shouldUseQuickLook: boolean;
  readonly category: "document" | "spreadsheet" | "presentation" | "archive" | "media" | "binary";
  readonly mimeType: string;
  readonly fileName: string;
}

const QUICK_LOOK_EXTENSION_MAP: Readonly<
  Record<string, { readonly category: QuickLookDescriptor["category"]; readonly mimeType: string }>
> = {
  pdf: { category: "document", mimeType: "application/pdf" },
  doc: { category: "document", mimeType: "application/msword" },
  docx: {
    category: "document",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  rtf: { category: "document", mimeType: "application/rtf" },
  pages: { category: "document", mimeType: "application/vnd.apple.pages" },
  xls: { category: "spreadsheet", mimeType: "application/vnd.ms-excel" },
  xlsx: {
    category: "spreadsheet",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
  numbers: { category: "spreadsheet", mimeType: "application/vnd.apple.numbers" },
  ppt: { category: "presentation", mimeType: "application/vnd.ms-powerpoint" },
  pptx: {
    category: "presentation",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  },
  key: { category: "presentation", mimeType: "application/vnd.apple.keynote" },
  zip: { category: "archive", mimeType: "application/zip" },
  tar: { category: "archive", mimeType: "application/x-tar" },
  gz: { category: "archive", mimeType: "application/gzip" },
  tgz: { category: "archive", mimeType: "application/gzip" },
  "7z": { category: "archive", mimeType: "application/x-7z-compressed" },
  png: { category: "media", mimeType: "image/png" },
  jpg: { category: "media", mimeType: "image/jpeg" },
  jpeg: { category: "media", mimeType: "image/jpeg" },
  webp: { category: "media", mimeType: "image/webp" },
  gif: { category: "media", mimeType: "image/gif" },
  heic: { category: "media", mimeType: "image/heic" },
  bmp: { category: "media", mimeType: "image/bmp" },
  tiff: { category: "media", mimeType: "image/tiff" },
  mp4: { category: "media", mimeType: "video/mp4" },
  mov: { category: "media", mimeType: "video/quicktime" },
  mp3: { category: "media", mimeType: "audio/mpeg" },
  wav: { category: "media", mimeType: "audio/wav" },
  m4a: { category: "media", mimeType: "audio/mp4" },
  sqlite: { category: "binary", mimeType: "application/vnd.sqlite3" },
  db: { category: "binary", mimeType: "application/octet-stream" },
  wasm: { category: "binary", mimeType: "application/wasm" },
  exe: { category: "binary", mimeType: "application/octet-stream" },
  dmg: { category: "binary", mimeType: "application/octet-stream" },
  ipa: { category: "binary", mimeType: "application/octet-stream" },
  usdz: { category: "media", mimeType: "model/vnd.usdz+zip" },
};

/** Routes heavy Office/PDF/media/archive files to native iOS `QLPreviewController` instead of WASM. */
export function detectQuickLookFile(filePath: string): QuickLookDescriptor {
  const normalized = filePath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  const fileName = segments[segments.length - 1] || normalized;
  const dotIdx = fileName.lastIndexOf(".");
  const ext = dotIdx > 0 ? fileName.slice(dotIdx + 1).toLowerCase() : "";
  const match = QUICK_LOOK_EXTENSION_MAP[ext];
  if (match) {
    return {
      shouldUseQuickLook: true,
      category: match.category,
      mimeType: match.mimeType,
      fileName,
    };
  }
  return {
    shouldUseQuickLook: false,
    category: "binary",
    mimeType: "application/octet-stream",
    fileName,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function decodeBase64ToUtf8(base64: string): string {
  const normalized = base64.replaceAll("-", "+").replaceAll("_", "/").trim();
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}
