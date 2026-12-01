const YAMUX_VERSION = 0;
const HEADER_SIZE = 12;

const TYPE_DATA = 0x0;
const TYPE_WINDOW_UPDATE = 0x1;
const TYPE_PING = 0x2;
const TYPE_GO_AWAY = 0x3;

const FLAG_SYN = 0x1;
const FLAG_ACK = 0x2;
const FLAG_FIN = 0x4;
const FLAG_RST = 0x8;

const GO_AWAY_NORMAL = 0x0;
const GO_AWAY_PROTOCOL_ERROR = 0x1;

const INITIAL_STREAM_WINDOW = 256 * 1024;
const WINDOW_UPDATE_THRESHOLD = 128 * 1024;
const MAX_SEND_CHUNK = 32 * 1024;
const MAX_RECV_FRAME = 2 * 1024 * 1024;
const MAX_CLIENT_STREAM_ID = 0x7ffffffd;

interface ReadWaiter {
  resolve: (chunk: Uint8Array<ArrayBuffer> | null) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface WindowWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export interface YamuxSessionHooks {
  readonly initialNextStreamId?: number;
  readonly onStreamIdAdvanced?: (nextStreamId: number) => void;
  readonly onPingAck?: (opaque: number) => void;
  readonly onActivity?: () => void;
  readonly onClosed?: (reason: string) => void;
}

function writeHeader(
  target: Uint8Array,
  offset: number,
  type: number,
  flags: number,
  streamId: number,
  length: number,
): void {
  const view = new DataView(target.buffer, target.byteOffset + offset, HEADER_SIZE);
  view.setUint8(0, YAMUX_VERSION);
  view.setUint8(1, type);
  view.setUint16(2, flags, false);
  view.setUint32(4, streamId >>> 0, false);
  view.setUint32(8, length >>> 0, false);
}

function buildControlFrame(
  type: number,
  flags: number,
  streamId: number,
  length: number,
): Uint8Array {
  const frame = new Uint8Array(HEADER_SIZE);
  writeHeader(frame, 0, type, flags, streamId, length);
  return frame;
}

export class YamuxStream {
  readonly id: number;
  private readonly session: YamuxClientSession;
  private sendWindow = INITIAL_STREAM_WINDOW;
  private recvWindow = INITIAL_STREAM_WINDOW;
  private unackedRecv = 0;
  private readonly queue: Array<Uint8Array<ArrayBuffer>> = [];
  private readWaiter: ReadWaiter | null = null;
  private readonly windowWaiters: Array<WindowWaiter> = [];
  private synPending = true;
  private localClosed = false;
  private remoteClosed = false;
  private error: Error | null = null;

  constructor(id: number, session: YamuxClientSession) {
    this.id = id;
    this.session = session;
  }

  async write(data: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (data.byteLength === 0) {
      this.flushSyn();
      return;
    }
    let offset = 0;
    while (offset < data.byteLength) {
      if (this.error) throw this.error;
      if (this.localClosed) throw new Error("Yamux stream write side closed");
      if (signal?.aborted) throw new Error("Yamux stream write aborted");

      if (this.sendWindow <= 0) {
        await this.waitForSendWindow(signal);
        continue;
      }

      const chunkLength = Math.min(data.byteLength - offset, this.sendWindow, MAX_SEND_CHUNK);
      const slice = data.subarray(offset, offset + chunkLength);
      this.sendWindow -= chunkLength;

      if (this.synPending) {
        // Coalesce WindowUpdate(SYN) and the first DATA frame into one binary WS message.
        const packet = new Uint8Array(HEADER_SIZE * 2 + chunkLength);
        writeHeader(packet, 0, TYPE_WINDOW_UPDATE, FLAG_SYN, this.id, 0);
        writeHeader(packet, HEADER_SIZE, TYPE_DATA, 0, this.id, chunkLength);
        packet.set(slice, HEADER_SIZE * 2);
        this.synPending = false;
        this.session.sendRaw(packet);
      } else {
        const packet = new Uint8Array(HEADER_SIZE + chunkLength);
        writeHeader(packet, 0, TYPE_DATA, 0, this.id, chunkLength);
        packet.set(slice, HEADER_SIZE);
        this.session.sendRaw(packet);
      }

      offset += chunkLength;
    }
  }

  async read(signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
    if (this.queue.length > 0) {
      const chunk = this.queue.shift()!;
      this.ackConsumed(chunk.byteLength);
      if (this.localClosed && this.remoteClosed && this.queue.length === 0) {
        this.session.detachStream(this.id);
      }
      return chunk;
    }
    if (this.error) throw this.error;
    if (this.remoteClosed) {
      if (this.localClosed) {
        this.session.detachStream(this.id);
      }
      return null;
    }
    if (signal?.aborted) throw new Error("Yamux stream read aborted");
    if (this.readWaiter !== null) {
      throw new Error("Concurrent read on yamux stream is not supported");
    }

    return new Promise<Uint8Array<ArrayBuffer> | null>((resolve, reject) => {
      const onAbort = () => {
        if (this.readWaiter !== null) {
          this.readWaiter = null;
          reject(new Error("Yamux stream read aborted"));
        }
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.readWaiter = { resolve, reject, cleanup };
    });
  }

  close(): void {
    if (this.localClosed) return;
    this.localClosed = true;
    if (!this.error && !this.synPending) {
      this.session.sendFrameBestEffort(TYPE_WINDOW_UPDATE, FLAG_FIN, this.id, 0);
    }
    this.rejectWindowWaiters(new Error("Yamux stream closed"));
    // Keep the read side registered until remote FIN/RST arrives so half-closed replies still stream in.
    if (this.remoteClosed && this.queue.length === 0) {
      this.session.detachStream(this.id);
    }
  }

  reset(reason: string = "Yamux stream reset"): void {
    const alreadyFailed = this.error !== null;
    const wasLocalClosed = this.localClosed;
    this.localClosed = true;
    this.remoteClosed = true;
    if (!alreadyFailed) {
      this.error = new Error(reason);
    }
    if (!alreadyFailed && !this.synPending) {
      // Emit FIN followed by RST so yamux-js (which ignores RST for 'end'/'close' events) aborts immediately.
      if (!wasLocalClosed) {
        const frames = new Uint8Array(HEADER_SIZE * 2);
        writeHeader(frames, 0, TYPE_WINDOW_UPDATE, FLAG_FIN, this.id, 0);
        writeHeader(frames, HEADER_SIZE, TYPE_WINDOW_UPDATE, FLAG_RST, this.id, 0);
        this.session.sendRawBestEffort(frames);
      } else {
        this.session.sendFrameBestEffort(TYPE_WINDOW_UPDATE, FLAG_RST, this.id, 0);
      }
    }
    this.queue.length = 0;
    this.session.detachStream(this.id);
    this.failWaiters(this.error!);
  }

  /** @internal */
  remainingRecvWindow(): number {
    return this.recvWindow;
  }

  /** @internal */
  onRemoteData(payload: Uint8Array<ArrayBuffer>, flags: number): void {
    if (payload.byteLength > this.recvWindow) {
      this.reset("Yamux receive window exceeded");
      return;
    }
    this.recvWindow -= payload.byteLength;

    if (payload.byteLength > 0) {
      if (this.readWaiter !== null) {
        const waiter = this.readWaiter;
        this.readWaiter = null;
        waiter.cleanup();
        this.ackConsumed(payload.byteLength);
        waiter.resolve(payload);
      } else {
        this.queue.push(payload);
      }
    }

    if ((flags & FLAG_RST) !== 0) {
      this.failFromRemote("Yamux stream reset by host");
      return;
    }
    if ((flags & FLAG_FIN) !== 0) {
      this.markRemoteFin();
    }
  }

  /** @internal */
  onRemoteWindowUpdate(delta: number, flags: number): void {
    if ((flags & FLAG_RST) !== 0) {
      this.failFromRemote("Yamux stream reset by host");
      return;
    }
    if (delta > 0) {
      this.sendWindow = Math.min(0x7fffffff, this.sendWindow + delta);
      this.wakeWindowWaiters();
    }
    if ((flags & FLAG_FIN) !== 0) {
      this.markRemoteFin();
    }
  }

  /** @internal */
  failFromRemote(reason: string): void {
    if (this.error !== null) return;
    this.remoteClosed = true;
    this.localClosed = true;
    this.error = new Error(reason);
    this.queue.length = 0;
    this.session.detachStream(this.id);
    this.failWaiters(this.error);
  }

  private flushSyn(): void {
    if (!this.synPending) return;
    this.synPending = false;
    this.session.sendRaw(buildControlFrame(TYPE_WINDOW_UPDATE, FLAG_SYN, this.id, 0));
  }

  private ackConsumed(bytes: number): void {
    this.unackedRecv += bytes;
    // Credit receive window even after local FIN (half-closed) until remote FIN/RST closes the read side.
    if (this.unackedRecv >= WINDOW_UPDATE_THRESHOLD && !this.remoteClosed && this.error === null) {
      const delta = this.unackedRecv;
      this.unackedRecv = 0;
      this.recvWindow += delta;
      this.session.sendFrameBestEffort(TYPE_WINDOW_UPDATE, 0, this.id, delta);
    }
  }

  private markRemoteFin(): void {
    this.remoteClosed = true;
    if (this.readWaiter !== null && this.queue.length === 0) {
      const waiter = this.readWaiter;
      this.readWaiter = null;
      waiter.cleanup();
      waiter.resolve(null);
    }
    if (this.localClosed && this.queue.length === 0) {
      this.session.detachStream(this.id);
    }
  }

  private waitForSendWindow(signal?: AbortSignal): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    if (signal?.aborted) return Promise.reject(new Error("Yamux stream write aborted"));
    return new Promise<void>((resolve, reject) => {
      const waiter: WindowWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      const onAbort = () => {
        const index = this.windowWaiters.indexOf(waiter);
        if (index !== -1) this.windowWaiters.splice(index, 1);
        reject(new Error("Yamux stream write aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.windowWaiters.push(waiter);
    });
  }

  private wakeWindowWaiters(): void {
    while (this.windowWaiters.length > 0 && this.sendWindow > 0) {
      const waiter = this.windowWaiters.shift()!;
      waiter.cleanup();
      waiter.resolve();
    }
  }

  private rejectWindowWaiters(error: Error): void {
    while (this.windowWaiters.length > 0) {
      const waiter = this.windowWaiters.shift()!;
      waiter.cleanup();
      waiter.reject(error);
    }
  }

  private failWaiters(error: Error): void {
    if (this.readWaiter !== null) {
      const waiter = this.readWaiter;
      this.readWaiter = null;
      waiter.cleanup();
      waiter.reject(error);
    }
    this.rejectWindowWaiters(error);
  }
}

export class YamuxClientSession {
  private readonly socket: WebSocket;
  private readonly hooks: YamuxSessionHooks;
  private readonly streams = new Map<number, YamuxStream>();
  private nextStreamId: number;
  private readonly pendingChunks: Array<Uint8Array<ArrayBuffer>> = [];
  private pendingHeadOffset = 0;
  private pendingBytes = 0;
  private readonly headerScratch = new Uint8Array(HEADER_SIZE);
  private readonly headerView = new DataView(this.headerScratch.buffer);
  private draining = false;
  private closed = false;

  constructor(socket: WebSocket, hooks: YamuxSessionHooks = {}) {
    this.socket = socket;
    this.hooks = hooks;
    const initial = hooks.initialNextStreamId ?? 1;
    this.nextStreamId = initial >= 1 && initial % 2 === 1 ? initial : 1;
  }

  isClosed(): boolean {
    return this.closed;
  }

  isDraining(): boolean {
    return this.draining || this.closed;
  }

  openStream(): YamuxStream {
    if (this.closed || this.draining) {
      throw new Error("Yamux session is closed or draining");
    }
    if (this.nextStreamId > MAX_CLIENT_STREAM_ID) {
      this.close(GO_AWAY_NORMAL, "Stream ID space exhausted");
      throw new Error("Yamux session stream ID space exhausted");
    }
    const id = this.nextStreamId;
    this.nextStreamId += 2;
    this.hooks.onStreamIdAdvanced?.(this.nextStreamId);
    const stream = new YamuxStream(id, this);
    this.streams.set(id, stream);
    return stream;
  }

  sendPing(opaque: number): boolean {
    if (this.closed) return false;
    return this.sendFrameBestEffort(TYPE_PING, FLAG_SYN, 0, opaque >>> 0);
  }

  private peekHeader(): void {
    let copied = 0;
    let chunkIdx = 0;
    let offset = this.pendingHeadOffset;
    while (copied < HEADER_SIZE) {
      const chunk = this.pendingChunks[chunkIdx]!;
      const available = chunk.byteLength - offset;
      const take = Math.min(HEADER_SIZE - copied, available);
      this.headerScratch.set(chunk.subarray(offset, offset + take), copied);
      copied += take;
      offset += take;
      if (offset === chunk.byteLength) {
        chunkIdx += 1;
        offset = 0;
      }
    }
  }

  private consumeBytes(count: number): Uint8Array<ArrayBuffer> {
    if (count === 0) return new Uint8Array(0);
    const first = this.pendingChunks[0]!;
    if (first.byteLength - this.pendingHeadOffset >= count) {
      const slice = first.slice(this.pendingHeadOffset, this.pendingHeadOffset + count);
      this.pendingHeadOffset += count;
      this.pendingBytes -= count;
      if (this.pendingHeadOffset === first.byteLength) {
        this.pendingChunks.shift();
        this.pendingHeadOffset = 0;
      }
      return slice;
    }
    const out = new Uint8Array(count);
    let written = 0;
    while (written < count) {
      const chunk = this.pendingChunks[0]!;
      const available = chunk.byteLength - this.pendingHeadOffset;
      const take = Math.min(count - written, available);
      out.set(chunk.subarray(this.pendingHeadOffset, this.pendingHeadOffset + take), written);
      written += take;
      this.pendingHeadOffset += take;
      this.pendingBytes -= take;
      if (this.pendingHeadOffset === chunk.byteLength) {
        this.pendingChunks.shift();
        this.pendingHeadOffset = 0;
      }
    }
    return out;
  }

  private discardBytes(count: number): void {
    let remaining = count;
    while (remaining > 0) {
      const chunk = this.pendingChunks[0]!;
      const available = chunk.byteLength - this.pendingHeadOffset;
      if (available <= remaining) {
        remaining -= available;
        this.pendingBytes -= available;
        this.pendingChunks.shift();
        this.pendingHeadOffset = 0;
      } else {
        this.pendingHeadOffset += remaining;
        this.pendingBytes -= remaining;
        remaining = 0;
      }
    }
  }

  onBinaryMessage(message: ArrayBuffer): void {
    if (this.closed) return;
    this.hooks.onActivity?.();

    const incoming = new Uint8Array(message);
    if (incoming.byteLength > 0) {
      this.pendingChunks.push(incoming);
      this.pendingBytes += incoming.byteLength;
    }

    while (this.pendingBytes >= HEADER_SIZE) {
      this.peekHeader();
      const version = this.headerView.getUint8(0);
      const type = this.headerView.getUint8(1);
      const flags = this.headerView.getUint16(2, false);
      const streamId = this.headerView.getUint32(4, false);
      const length = this.headerView.getUint32(8, false);

      if (version !== YAMUX_VERSION || type > TYPE_GO_AWAY) {
        this.close(GO_AWAY_PROTOCOL_ERROR, "Invalid yamux frame header");
        return;
      }

      if (type === TYPE_DATA) {
        if (streamId === 0) {
          this.close(GO_AWAY_PROTOCOL_ERROR, "Invalid stream ID 0 on data frame");
          return;
        }
        if (length > MAX_RECV_FRAME) {
          this.close(GO_AWAY_PROTOCOL_ERROR, "Yamux frame exceeds maximum size");
          return;
        }
        // Validate declared DATA frame length against the stream's remaining window as soon as the header completes.
        const targetStream = this.streams.get(streamId);
        if (targetStream && length > targetStream.remainingRecvWindow()) {
          targetStream.reset("Yamux receive window exceeded");
          this.close(GO_AWAY_PROTOCOL_ERROR, "Yamux stream receive window exceeded");
          return;
        }
        if (this.pendingBytes < HEADER_SIZE + length) {
          break;
        }
        this.discardBytes(HEADER_SIZE);
        const payload = this.consumeBytes(length);
        this.handleDataFrame(streamId, flags, payload);
      } else {
        this.discardBytes(HEADER_SIZE);
        this.handleControlFrame(type, flags, streamId, length);
      }

      if (this.closed) return;
    }
  }

  handleTransportClosed(reason: string = "Host WebSocket disconnected"): void {
    if (this.closed) return;
    this.closed = true;
    this.draining = true;
    this.pendingChunks.length = 0;
    this.pendingHeadOffset = 0;
    this.pendingBytes = 0;
    const active = Array.from(this.streams.values());
    this.streams.clear();
    for (const stream of active) {
      stream.failFromRemote(reason);
    }
    this.hooks.onClosed?.(reason);
  }

  close(code: number = GO_AWAY_NORMAL, reason: string = "Yamux session closed"): void {
    if (this.closed) return;
    this.sendFrameBestEffort(TYPE_GO_AWAY, 0, 0, code);
    this.handleTransportClosed(reason);
    try {
      this.socket.close(code === GO_AWAY_NORMAL ? 1000 : 1002, reason);
    } catch {
      // Socket may already be closing or closed.
    }
  }

  /** @internal */
  sendRaw(bytes: Uint8Array): void {
    if (this.closed) throw new Error("Yamux session is closed");
    try {
      this.socket.send(bytes);
    } catch {
      this.handleTransportClosed("Failed to write to host WebSocket");
      throw new Error("Host WebSocket write failed");
    }
  }

  /** @internal */
  sendRawBestEffort(bytes: Uint8Array): boolean {
    if (this.closed) return false;
    try {
      this.socket.send(bytes);
      return true;
    } catch {
      this.handleTransportClosed("Failed to write to host WebSocket");
      return false;
    }
  }

  /** @internal */
  sendFrameBestEffort(type: number, flags: number, streamId: number, length: number): boolean {
    if (this.closed) return false;
    try {
      this.socket.send(buildControlFrame(type, flags, streamId, length));
      return true;
    } catch {
      this.handleTransportClosed("Failed to write control frame");
      return false;
    }
  }

  /** @internal */
  detachStream(streamId: number): void {
    this.streams.delete(streamId);
    if (this.draining && !this.closed && this.streams.size === 0) {
      this.finalizeTransportClose(1000, "Host GoAway drained");
    }
  }

  private finalizeTransportClose(wsCode: number, reason: string): void {
    this.handleTransportClosed(reason);
    try {
      this.socket.close(wsCode, reason);
    } catch {
      // Socket may already be closed.
    }
  }

  private handleDataFrame(streamId: number, flags: number, payload: Uint8Array<ArrayBuffer>): void {
    const stream = this.streams.get(streamId);
    if (!stream) {
      if ((flags & (FLAG_FIN | FLAG_RST)) === 0) {
        this.sendFrameBestEffort(TYPE_WINDOW_UPDATE, FLAG_RST, streamId, 0);
      }
      return;
    }
    stream.onRemoteData(payload, flags);
  }

  private handleControlFrame(type: number, flags: number, streamId: number, length: number): void {
    if (type === TYPE_PING) {
      if ((flags & FLAG_SYN) !== 0) {
        this.sendFrameBestEffort(TYPE_PING, FLAG_ACK, 0, length);
      } else if ((flags & FLAG_ACK) !== 0) {
        this.hooks.onPingAck?.(length);
      }
      return;
    }
    if (type === TYPE_GO_AWAY) {
      if (length === GO_AWAY_NORMAL) {
        // Stop accepting new streams, let in-flight exchanges finish, then close the WebSocket cleanly.
        this.draining = true;
        if (this.streams.size === 0) {
          this.finalizeTransportClose(1000, "Host sent normal GoAway");
        }
      } else {
        this.finalizeTransportClose(1002, `Host sent error GoAway (${length})`);
      }
      return;
    }
    if (type === TYPE_WINDOW_UPDATE) {
      if (streamId === 0) {
        this.close(GO_AWAY_PROTOCOL_ERROR, "Invalid stream ID 0 on window update");
        return;
      }
      const stream = this.streams.get(streamId);
      if (!stream) {
        // Explicitly reject unsupported peer-initiated SYN streams so the peer does not hang waiting.
        if ((flags & FLAG_SYN) !== 0) {
          this.sendFrameBestEffort(TYPE_WINDOW_UPDATE, FLAG_RST, streamId, 0);
        }
        return;
      }
      stream.onRemoteWindowUpdate(length, flags);
    }
  }
}
