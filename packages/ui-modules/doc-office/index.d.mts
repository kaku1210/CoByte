export const MODULE_ID = "ui.doc-office";
export type OfficeKind = "docx" | "xlsx" | "pptx" | "csv";
export interface OfficeAttachmentDescriptor {
  id: string;
  name?: string;
  mimeType: string;
}
export function detectOfficeKind(fileName?: string, mimeType?: string): OfficeKind | null;
export function selectOfficeAttachments(data: unknown): OfficeAttachmentDescriptor[];
export function readZipEntries(
  input: Uint8Array | ArrayBuffer,
  filter?: (name: string) => boolean,
): Promise<Map<string, string>>;
export function parseDocxXml(
  xml: string,
): Array<
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "table"; rows: string[][] }
>;
export function parseXlsxEntries(
  entries: Map<string, string>,
): Array<{ name: string; rows: string[][] }>;
export function parsePptxEntries(
  entries: Map<string, string>,
): Array<{ number: number; title: string; bullets: string[] }>;
export function parseOfficeDocument(
  input: Uint8Array | ArrayBuffer,
  fileName?: string,
  mimeType?: string,
): Promise<
  | { kind: "docx"; fileName: string; sizeBytes: number; blocks: unknown[] }
  | {
      kind: "xlsx";
      fileName: string;
      sizeBytes: number;
      sheets: { name: string; rows: string[][] }[];
    }
  | {
      kind: "pptx";
      fileName: string;
      sizeBytes: number;
      slides: { number: number; title: string; bullets: string[] }[];
    }
>;
export function mount(container: unknown, context?: unknown): () => void;
