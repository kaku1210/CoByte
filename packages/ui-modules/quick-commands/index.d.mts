export const MODULE_ID = "ui.quick-commands";
export interface QuickCommandVar {
  name: string;
  placeholder: string;
}
export interface QuickCommandEntry {
  id: string;
  category: string;
  title: string;
  prompt: string;
  vars?: QuickCommandVar[];
}
export const DEFAULT_COMMANDS: QuickCommandEntry[];
export function renderCommandTemplate(template: string, values?: Record<string, string>): string;
export function filterCommands(
  commands: QuickCommandEntry[],
  query?: string,
  category?: string,
): QuickCommandEntry[];
export function mount(container: unknown, context?: unknown): () => void;
