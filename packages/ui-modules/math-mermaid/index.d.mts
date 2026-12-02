export const MODULE_ID = "ui.math-mermaid";
export interface ExtractedMathMermaidItem {
  kind: "math" | "mermaid";
  source: string;
  title: string;
}
export function extractMathAndMermaid(data: unknown): ExtractedMathMermaidItem[];
export function parseLatexToAst(input: string): { type: string; [key: string]: unknown };
export function parseMermaidDiagram(source: string): { kind: string; [key: string]: unknown };
export function mount(container: unknown, context?: unknown): () => void;
