import type { YamuxStream } from "./yamux.ts";

const ASCII = new TextEncoder();
const MAX_RESPONSE_HEADER_BYTES = 16 * 1024;
const MAX_CHUNK_LINE_BYTES = 256;
const MAX_TRAILER_BYTES = 4 * 1024;
const CR = 0x0d;
const LF = 0x0a;

export interface ParsedResponseHead {
  readonly statusCode: number;
  readonly contentLength: number | null;
  readonly chunked: boolean;
  readonly leftover: Uint8Array<ArrayBuffer>;
}

function concatBytes(
  left: Uint8Array<ArrayBuffer>,
  right: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  if (left.byteLength === 0) return right;
  if (right.byteLength === 0) return left;
  const merged = new Uint8Array(left.byteLength + right.byteLength);
  merged.set(left, 0);
  merged.set(right, left.byteLength);
  return merged;
}

function findHeaderEnd(bytes: Uint8Array, startAt: number): number {
  const from = Math.max(0, startAt);
  for (let i = from; i <= bytes.byteLength - 4; i += 1) {
    if (bytes[i] === CR && bytes[i + 1] === LF && bytes[i + 2] === CR && bytes[i + 3] === LF) {
      return i;
    }
  }
  return -1;
}

function findCrlf(bytes: Uint8Array, from: number): number {
  for (let i = from; i <= bytes.byteLength - 2; i += 1) {
    if (bytes[i] === CR && bytes[i + 1] === LF) return i;
  }
  return -1;
}

function decodeAsciiStrict(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const code = bytes[i]!;
    if (code === 0 || code > 0x7f) {
      throw new Error("Invalid non-ASCII byte in HTTP/1.1 framing");
    }
    out += String.fromCharCode(code);
  }
  return out;
}

// One fixed HTTP/1.1 envelope per stream; never forward caller headers, cookies, or queries.
export async function writeFixedRequest(
  stream: YamuxStream,
  path: string,
  body: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
): Promise<void> {
  const header = ASCII.encode(
    `POST ${path} HTTP/1.1\r\nHost: remote-gateway\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.byteLength}\r\nConnection: close\r\n\r\n`,
  );
  if (body.byteLength === 0) {
    await stream.write(header, signal);
    return;
  }
  if (header.byteLength + body.byteLength <= 32 * 1024) {
    await stream.write(concatBytes(header, body), signal);
    return;
  }
  await stream.write(header, signal);
  await stream.write(body, signal);
}

export async function readResponseHead(
  stream: YamuxStream,
  signal: AbortSignal,
): Promise<ParsedResponseHead> {
  let buffer: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  let headerEnd = -1;

  while (headerEnd === -1) {
    const chunk = await stream.read(signal);
    if (chunk === null) {
      throw new Error("Host closed stream before sending response headers");
    }
    const prevLen = buffer.byteLength;
    buffer = concatBytes(buffer, chunk);
    headerEnd = findHeaderEnd(buffer, prevLen - 3);
    const inspectedLen = headerEnd === -1 ? buffer.byteLength : headerEnd + 4;
    if (inspectedLen > MAX_RESPONSE_HEADER_BYTES) {
      throw new Error("Host response headers exceed 16 KiB limit");
    }
  }

  const headText = decodeAsciiStrict(buffer.subarray(0, headerEnd));
  const lines = headText.split("\r\n");
  const statusLine = lines[0] ?? "";
  const statusMatch = /^HTTP\/1\.[01] ([0-9]{3})(?: [^\r\n]*)?$/u.exec(statusLine);
  if (!statusMatch) {
    throw new Error("Malformed HTTP/1.1 status line from host");
  }
  const statusCode = Number(statusMatch[1]);

  let contentLength: number | null = null;
  let chunked = false;

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      throw new Error("Malformed HTTP/1.1 header line from host");
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "content-length") {
      if (!/^[0-9]+$/u.test(value)) {
        throw new Error("Invalid Content-Length header from host");
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error("Content-Length out of range");
      }
      if (contentLength !== null && contentLength !== parsed) {
        throw new Error("Conflicting Content-Length headers from host");
      }
      contentLength = parsed;
    } else if (name === "transfer-encoding") {
      const normalized = value.toLowerCase();
      if (normalized !== "chunked") {
        throw new Error("Unsupported Transfer-Encoding from host");
      }
      chunked = true;
    }
  }

  if (chunked && contentLength !== null) {
    throw new Error("Host sent both Transfer-Encoding and Content-Length");
  }

  const leftover = buffer.subarray(headerEnd + 4);
  return { statusCode, contentLength, chunked, leftover };
}

type ChunkState = "size" | "data" | "crlf" | "trailers" | "done";

class ChunkedBodyDecoder {
  private state: ChunkState = "size";
  private pending: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  private remaining = 0;
  private trailerBytes = 0;

  isDone(): boolean {
    return this.state === "done";
  }

  push(input: Uint8Array<ArrayBuffer>, maxChunkSize: number): Array<Uint8Array<ArrayBuffer>> {
    if (this.state === "done") {
      if (input.byteLength > 0) {
        throw new Error("Unexpected trailing bytes after final chunk");
      }
      return [];
    }

    const out: Array<Uint8Array<ArrayBuffer>> = [];
    let buf = concatBytes(this.pending, input);
    let offset = 0;

    while (offset < buf.byteLength) {
      if (this.state === "size") {
        const lineEnd = findCrlf(buf, offset);
        if (lineEnd === -1) {
          if (buf.byteLength - offset > MAX_CHUNK_LINE_BYTES) {
            throw new Error("Chunk size line exceeds limit");
          }
          break;
        }
        if (lineEnd - offset > MAX_CHUNK_LINE_BYTES) {
          throw new Error("Chunk size line exceeds limit");
        }
        const line = decodeAsciiStrict(buf.subarray(offset, lineEnd));
        const semi = line.indexOf(";");
        const hex = (semi === -1 ? line : line.slice(0, semi)).trim();
        if (!/^[0-9a-fA-F]+$/u.test(hex)) {
          throw new Error("Invalid hex chunk size");
        }
        const size = Number.parseInt(hex, 16);
        if (!Number.isSafeInteger(size) || size < 0 || size > maxChunkSize) {
          throw new Error("Chunk size out of bounds");
        }
        offset = lineEnd + 2;
        if (size === 0) {
          this.state = "trailers";
        } else {
          this.remaining = size;
          this.state = "data";
        }
        continue;
      }

      if (this.state === "data") {
        const available = buf.byteLength - offset;
        const take = Math.min(available, this.remaining);
        out.push(buf.slice(offset, offset + take));
        offset += take;
        this.remaining -= take;
        if (this.remaining === 0) {
          this.state = "crlf";
        }
        continue;
      }

      if (this.state === "crlf") {
        if (buf.byteLength - offset < 2) break;
        if (buf[offset] !== CR || buf[offset + 1] !== LF) {
          throw new Error("Missing CRLF after chunk payload");
        }
        offset += 2;
        this.state = "size";
        continue;
      }

      if (this.state === "trailers") {
        const lineEnd = findCrlf(buf, offset);
        if (lineEnd === -1) {
          if (this.trailerBytes + (buf.byteLength - offset) > MAX_TRAILER_BYTES) {
            throw new Error("Chunk trailers exceed limit");
          }
          break;
        }
        const lineLen = lineEnd - offset;
        this.trailerBytes += lineLen + 2;
        if (this.trailerBytes > MAX_TRAILER_BYTES) {
          throw new Error("Chunk trailers exceed limit");
        }
        offset = lineEnd + 2;
        if (lineLen === 0) {
          this.state = "done";
          if (offset < buf.byteLength) {
            throw new Error("Unexpected trailing bytes after chunked body");
          }
          break;
        }
      }
    }

    this.pending = offset < buf.byteLength ? buf.slice(offset) : new Uint8Array(0);
    return out;
  }

  finish(): void {
    if (this.state !== "done" || this.pending.byteLength > 0) {
      throw new Error("Truncated chunked HTTP response");
    }
  }
}

export class BufferBudgetExceededError extends Error {
  constructor() {
    super("Relay aggregate buffer budget exceeded");
    this.name = "BufferBudgetExceededError";
  }
}

export async function readBoundedBody(
  stream: YamuxStream,
  head: ParsedResponseHead,
  maxBytes: number,
  signal: AbortSignal,
  reserveBytes?: (bytes: number) => boolean,
): Promise<Uint8Array<ArrayBuffer>> {
  if (head.contentLength !== null && head.contentLength > maxBytes) {
    throw new Error("Response body exceeds limit");
  }

  if (head.contentLength !== null) {
    const expected = head.contentLength;
    if (expected === 0) {
      if (head.leftover.byteLength > 0) {
        throw new Error("Host sent more bytes than Content-Length");
      }
      return new Uint8Array(0);
    }
    if (head.leftover.byteLength > expected) {
      throw new Error("Host sent more bytes than Content-Length");
    }
    if (reserveBytes && !reserveBytes(expected)) {
      throw new BufferBudgetExceededError();
    }
    const target = new Uint8Array(expected);
    target.set(head.leftover, 0);
    let total = head.leftover.byteLength;
    while (total < expected) {
      const chunk = await stream.read(signal);
      if (chunk === null) {
        throw new Error("Truncated HTTP response body");
      }
      if (total + chunk.byteLength > expected) {
        throw new Error("Host sent more bytes than Content-Length");
      }
      target.set(chunk, total);
      total += chunk.byteLength;
    }
    return target;
  }

  const parts: Array<Uint8Array<ArrayBuffer>> = [];
  let total = 0;

  const append = (part: Uint8Array<ArrayBuffer>): number => {
    if (part.byteLength === 0) return total;
    const nextTotal = total + part.byteLength;
    if (nextTotal > maxBytes) {
      throw new Error("Response body exceeds limit");
    }
    if (reserveBytes && !reserveBytes(part.byteLength)) {
      throw new BufferBudgetExceededError();
    }
    total = nextTotal;
    parts.push(part);
    return total;
  };

  if (head.chunked) {
    const decoder = new ChunkedBodyDecoder();
    for (const part of decoder.push(head.leftover, maxBytes)) {
      total = append(part);
    }
    while (!decoder.isDone()) {
      const chunk = await stream.read(signal);
      if (chunk === null) break;
      for (const part of decoder.push(chunk, maxBytes)) {
        total = append(part);
      }
    }
    decoder.finish();
  } else {
    total = append(head.leftover);
    while (true) {
      const chunk = await stream.read(signal);
      if (chunk === null) break;
      total = append(chunk);
    }
  }

  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!;
  if (reserveBytes && !reserveBytes(total)) {
    throw new BufferBudgetExceededError();
  }
  const result = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    result.set(part, cursor);
    cursor += part.byteLength;
  }
  return result;
}

export function createStreamingBody(
  stream: YamuxStream,
  head: ParsedResponseHead,
  maxChunkSize: number,
  onDone: () => void,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const decoder = head.chunked ? new ChunkedBodyDecoder() : null;
  let remainingFixed = head.contentLength;
  let pendingInitial: Uint8Array<ArrayBuffer> | null =
    head.leftover.byteLength > 0 ? head.leftover : null;
  let finished = false;

  const finalize = (resetStream: boolean) => {
    if (finished) return;
    finished = true;
    if (resetStream) {
      stream.reset("SSE stream cancelled");
    } else {
      stream.close();
    }
    onDone();
  };

  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      try {
        while (true) {
          let raw: Uint8Array<ArrayBuffer> | null;
          if (pendingInitial !== null) {
            raw = pendingInitial;
            pendingInitial = null;
          } else {
            if (decoder?.isDone() || remainingFixed === 0) {
              finalize(false);
              controller.close();
              return;
            }
            raw = await stream.read();
          }

          if (raw === null) {
            if (decoder) {
              decoder.finish();
            } else if (remainingFixed !== null && remainingFixed > 0) {
              throw new Error("Truncated streaming response");
            }
            finalize(false);
            controller.close();
            return;
          }

          if (decoder) {
            const parts = decoder.push(raw, maxChunkSize);
            for (const part of parts) {
              if (part.byteLength > 0) controller.enqueue(part);
            }
            if (decoder.isDone()) {
              finalize(false);
              controller.close();
              return;
            }
            if (parts.length > 0) return;
          } else if (remainingFixed !== null) {
            const slice = raw.byteLength > remainingFixed ? raw.subarray(0, remainingFixed) : raw;
            remainingFixed -= slice.byteLength;
            if (slice.byteLength > 0) {
              controller.enqueue(slice);
              return;
            }
            if (remainingFixed === 0) {
              finalize(false);
              controller.close();
              return;
            }
          } else if (raw.byteLength > 0) {
            controller.enqueue(raw);
            return;
          }
        }
      } catch (error) {
        finalize(true);
        controller.error(error);
      }
    },
    cancel() {
      finalize(true);
    },
  });
}
