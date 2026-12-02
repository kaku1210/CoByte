export const MODULE_ID = "ui.media-viewer";
export interface MediaAttachmentDescriptor {
  id: string;
  name?: string;
  mimeType: string;
}
export function selectImageAttachments(data: unknown): MediaAttachmentDescriptor[];
export function mount(container: unknown, context?: unknown): () => void;
