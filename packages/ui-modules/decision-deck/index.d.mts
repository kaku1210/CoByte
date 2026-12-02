export const MODULE_ID = "ui.decision-deck";
export interface DecisionCardInput {
  id: string;
  kind: "approval" | "question";
  text: string;
  risk?: "standard" | "high";
  desktopOnly?: boolean;
  questions?: { id: string; text: string; options: string[] }[];
}
export function classifyCardRisk(card: DecisionCardInput): {
  level: "standard" | "high";
  desktopOnly: boolean;
  reason: string;
};
export function selectDecisionCards(data: unknown): DecisionCardInput[];
export function mount(container: unknown, context?: unknown): () => void;
