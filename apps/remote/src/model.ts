import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";

export type Tier = 0 | 1 | 2;
export interface Shell {
  seq: number;
  projects: { id: string; title: string }[];
  threads: { id: string; title: string; projectId: string; running: boolean }[];
  panel?: JsonNode;
}
export interface Block {
  offset: number;
  kind: "paragraph" | "code" | "heading";
  text: string;
}
export interface Attachment {
  id: string;
  name?: string;
  mimeType: string;
}
export interface Message {
  id: string;
  role: string;
  text: string;
  attachments?: Attachment[];
  blocks?: Block[];
  pending?: boolean;
}
export interface Card {
  id: string;
  kind: "approval" | "question";
  text: string;
  questions?: { id: string; text: string; options: string[] }[];
}
export interface Thread {
  seq: number;
  messages: Message[];
  cards: Card[];
  historyCursor?: string | null;
  running: boolean;
}
export type WriteOp = "message.send" | "approval.respond" | "question.respond";
export interface Command {
  stopped?: boolean;
  op: WriteOp;
  args: {
    threadId: string;
    commandId: string;
    text?: string;
    requestId?: string;
    decision?: "allow" | "deny";
    answers?: Record<string, string>;
  };
}
export type Action =
  | { type: "begin"; fragment: string; tier: Tier }
  | { type: "confirm"; sas: string }
  | { type: "resume" }
  | { type: "forget" }
  | { type: "refresh" }
  | { type: "visible"; active: boolean }
  | { type: "select"; id: string | null }
  | { type: "history" }
  | { type: "resolve-write"; id: string; retry: boolean }
  | { type: "write"; command: Command }
  | { type: "media"; attachmentId: string; original: boolean; ticket: string }
  | { type: "module"; open: boolean };
export type Notice =
  | { type: "sas"; value: string }
  | { type: "paired"; tier: Tier }
  | { type: "locked"; reason: string }
  | { type: "shell"; value: Shell }
  | { type: "thread"; id: string; value: Thread }
  | { type: "outbox"; items: Command[] }
  | { type: "status"; value: "Idle" | "Sending" | "Live" | "Sleeping" }
  | { type: "media"; ticket: string; blob: Blob | null; error?: string }
  | { type: "module"; bytes: Uint8Array<ArrayBuffer> | null }
  | { type: "error"; message: string };
export const emptyShell: Shell = { seq: 0, projects: [], threads: [] };
export const emptyThread: Thread = { seq: 0, messages: [], cards: [], running: false };
