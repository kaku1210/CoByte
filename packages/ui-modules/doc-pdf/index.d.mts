export const MODULE_ID = "ui.doc-pdf";
export interface PdfAttachmentDescriptor {
  id: string;
  name?: string;
  mimeType: string;
}
export interface ParsedPdfPage {
  number: number;
  widthPt: number;
  heightPt: number;
  lines: string[];
}
export interface ParsedPdfDocument {
  fileName: string;
  version: string;
  sizeBytes: number;
  objectCount: number;
  metadata: {
    title: string;
    author: string;
    subject: string;
    creator: string;
  };
  pages: ParsedPdfPage[];
}
export function selectPdfAttachments(data: unknown): PdfAttachmentDescriptor[];
export function extractPdfTextFromStream(streamText: string): string[];
export function parsePdfBytes(
  input: Uint8Array | ArrayBuffer,
  fileName?: string,
): Promise<ParsedPdfDocument>;
export function mount(container: unknown, context?: unknown): () => void;
