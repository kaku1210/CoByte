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

function buildControlFrame(type: number, flags: number, streamId: number, length: number): Uint8Array {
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
      return chunk;
    }
    if (this.error) throw this.error;
    if (this.remoteClosed) return null;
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
    this.session.detachStream(this.id);
    this.rejectWindowWaiters(new Error("Yamux stream closed"));
  }

  reset(reason: string = "Yamux stream reset"): void {
    const alreadyFailed = this.error !== null;
    this.localClosed = true;
    this.remoteClosed = true;
    if (!alreadyFailed) {
      this.error = new Error(reason);
    }
    if (!alreadyFailed && !this.synPending) {
      this.session.sendFrameBestEffort(TYPE_WINDOW_UPDATE, FLAG_RST, this.id, 0);
    }
    this.queue.length = 0;
    this.session.detachStream(this.id);
    this.failWaiters(this.error!);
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
    if (
      this.unackedRecv >= WINDOW_UPDATE_THRESHOLD &&
      !this.remoteClosed &&
      !this.localClosed &&
      this.error === null
    ) {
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
  private pending: Uint8Array<ArrayBuffer> = new Uint8Array(0);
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

  openStream(): YamuxStream {
    if (this.closed) {
      throw new Error("Yamux session is closed");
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

  onBinaryMessage(message: ArrayBuffer): void {
    if (this.closed) return;
    this.hooks.onActivity?.();

    const incoming = new Uint8Array(message);
    let buffer: Uint8Array<ArrayBuffer>;
    if (this.pending.byteLength > 0) {
      buffer = new Uint8Array(this.pending.byteLength + incoming.byteLength);
      buffer.set(this.pending, 0);
      buffer.set(incoming, this.pending.byteLength);
    } else {
      buffer = incoming;
    }

    let offset = 0;
    while (buffer.byteLength - offset >= HEADER_SIZE) {
      const view = new DataView(buffer.buffer, buffer.byteOffset + offset, HEADER_SIZE);
      const version = view.getUint8(0);
      const type = view.getUint8(1);
      const flags = view.getUint16(2, false);
      const streamId = view.getUint32(4, false);
      const length = view.getUint32(8, false);

      if (version !== YAMUX_VERSION || type > TYPE_GO_AWAY) {
        this.close(GO_AWAY_PROTOCOL_ERROR, "Invalid yamux frame header");
        return;
      }

      if (type === TYPE_DATA) {
        if (length > MAX_RECV_FRAME) {
          this.close(GO_AWAY_PROTOCOL_ERROR, "Yamux frame exceeds maximum size");
          return;
        }
        const frameEnd = offset + HEADER_SIZE + length;
        if (frameEnd > buffer.byteLength) break;
        const payload = buffer.slice(offset + HEADER_SIZE, frameEnd);
        offset = frameEnd;
        this.handleDataFrame(streamId, flags, payload);
      } else {
        offset += HEADER_SIZE;
        this.handleControlFrame(type, flags, streamId, length);
      }

      if (this.closed) return;
    }

    this.pending = offset < buffer.byteLength ? buffer.slice(offset) : new Uint8Array(0);
  }

  handleTransportClosed(reason: string = "Host WebSocket disconnected"): void {
    if (this.closed) return;
    this.closed = true;
    this.pending = new Uint8Array(0);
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
  }

  private handleDataFrame(
    streamId: number,
    flags: number,
    payload: Uint8Array<ArrayBuffer>,
  ): void {
    if (streamId === 0) {
      this.close(GO_AWAY_PROTOCOL_ERROR, "Invalid stream ID 0 on data frame");
      return;
    }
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
      this.handleTransportClosed("Host sent GoAway");
      return;
    }
    if (type === TYPE_WINDOW_UPDATE) {
      if (streamId === 0) {
        this.close(GO_AWAY_PROTOCOL_ERROR, "Invalid stream ID 0 on window update");
        return;
      }
      const stream = this.streams.get(streamId);
      if (!stream) return;
      stream.onRemoteWindowUpdate(length, flags);
    }
  }
}
