import type { Block, Message } from "./model";
interface Parsed {
  text: string;
  settled: Block[];
  tail: string;
  blocks: Block[];
}
const cache = new Map<string, Parsed>();

// Blank lines and closing fences delimit immutable blocks. Revisit only the unfinished tail on append.
export function parseMessage(message: Message): Message {
  let prior = cache.get(message.id);
  if (prior?.text === message.text) return { ...message, blocks: prior.blocks };
  if (prior && !message.text.startsWith(prior.text)) prior = undefined;
  const input = prior ? prior.tail + message.text.slice(prior.text.length) : message.text;
  const settled = prior?.settled.slice() ?? [];
  let pos = 0;
  function block(raw: string): Block {
    const offset = message.text.length - input.length + pos;
    if (raw.startsWith("```"))
      return {
        offset,
        kind: "code",
        text: raw.replace(/^```[^\n]*\n?/u, "").replace(/\n```\s*$/u, ""),
      };
    if (/^#{1,6} /u.test(raw))
      return { offset, kind: "heading", text: raw.replace(/^#{1,6} /u, "") };
    return { offset, kind: "paragraph", text: raw };
  }
  while (pos < input.length) {
    const rest = input.slice(pos);
    const boundary = rest.startsWith("```")
      ? /\n```[ \t]*(?:\n|$)/u.exec(rest)
      : /\n\s*\n|\n(?=```)/u.exec(rest);
    if (!boundary) break;
    const end = boundary.index + boundary[0].length;
    const raw = rest.slice(0, end).trimEnd();
    if (raw) settled.push(block(raw));
    pos += end;
  }
  const tail = input.slice(pos);
  const blocks = tail ? [...settled, block(tail)] : settled;
  cache.set(message.id, { text: message.text, settled, tail, blocks });
  if (cache.size > 2048) cache.delete(cache.keys().next().value!);
  return { ...message, blocks };
}
