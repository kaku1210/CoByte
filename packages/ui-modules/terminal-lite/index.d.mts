export const MODULE_ID = "ui.terminal-lite";
export const DEFAULT_CAPACITY: number;
export interface NormalizedLogLine {
  text: string;
  level: "info" | "warn" | "error";
}
export interface BufferedLogLine extends NormalizedLogLine {
  seq: number;
}
export function normalizeLogLine(raw: unknown): NormalizedLogLine;
export class BoundedLogBuffer {
  capacity: number;
  lines: BufferedLogLine[];
  dropped: number;
  seq: number;
  constructor(capacity?: number);
  push(chunk: string): number;
  replace(chunks: string[]): void;
  query(filter?: string, level?: string): BufferedLogLine[];
}
export function mount(container: unknown, context?: unknown): () => void;
