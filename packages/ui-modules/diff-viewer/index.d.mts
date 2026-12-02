export const MODULE_ID = "ui.diff-viewer";
export interface ParsedDiffLine {
  kind: "hunk" | "add" | "del" | "ctx" | "meta";
  oldLine: string;
  newLine: string;
  text: string;
}
export interface ParsedDiffFile {
  path: string;
  status: "M" | "A" | "D";
  additions: number;
  deletions: number;
  lines: ParsedDiffLine[];
}
export function parseUnifiedDiff(rawText: string): ParsedDiffFile[];
export function extractDiffsFromData(data: unknown): ParsedDiffFile[];
export function mount(container: unknown, context?: unknown): () => void;
