# Remote Full-RPC and PTY Multiplex Tunnel

## Purpose

Define the backward-compatible protocol extensions to `builtin.remote-gateway`, `RemoteGatewayHttp.ts`, `RemoteOrchestration.ts`, and `infra/cobyte-relay` that enable incremental rich streaming, encrypted chunked media uploads, broadened `full`-access `actionToken` authorization, and a PoP-gated E2EE WebSocket multiplex tunnel for full RPC and interactive PTY sessions without mutating core `Orchestrator` or `seam-ledger.json`.

## ADDED Requirements

### Requirement: Backward-compatible incremental text delta and rich turnItems SSE

`RemoteOrchestration.ts` and `RemoteGatewayHttp.ts` SHALL extend `/v1/remote/events` to emit encrypted incremental delta events (`text.delta`, `reasoning.delta`, `tool.group.update`, `turn.item.upsert`, `turn.item.final`, `approval.update`, `queue.update`) keyed by monotonic `seq`, while preserving full backward compatibility with Phase 1 `chat` clients and `afterSequence` / `resumeFrom` snapshot recovery.

#### Scenario: Active thread streams incremental text and tool items

- **WHEN** an agent turn produces streaming assistant text, reasoning chunks, and read-only tool calls while a paired iOS client is subscribed to `/v1/remote/events`
- **THEN** the host emits encrypted incremental `text.delta`, `reasoning.delta`, and `turn.item.*` frames with strictly increasing `seq` values rather than resending the full message array on every token

#### Scenario: Stale cursor falls back cleanly to bounded snapshot

- **WHEN** a reconnecting client supplies an `afterSequence` cursor older than the host's in-memory delta ring buffer
- **THEN** the host emits a bounded thread snapshot frame with the current `seq` and `historyCursor` so the client reconciles without dropping messages

#### Scenario: Legacy Phase 1 client connects to enriched host

- **WHEN** an older Phase 1 remote client negotiates `/v1/remote/events` without declaring incremental delta capabilities
- **THEN** the host continues delivering compatible Phase 1 event frames without rejecting the session

### Requirement: Encrypted 64 KB AEAD chunked media.upload

`builtin.remote-gateway` and `RemoteGatewayHttp.ts` SHALL provide E2EE chunked upload operations (`media.upload.init`, `media.upload.chunk`, `media.upload.commit`, `media.upload.abort`) using 64 KB AEAD chunks with per-chunk derived nonces and AAD bound to `(uploadId, chunkIndex, isFinal, deviceId)`.

#### Scenario: Valid chunked image upload commits to attachment store

- **WHEN** a paired client uploads a multi-chunk encrypted image via `media.upload.init`, sequential or out-of-order `media.upload.chunk` calls, and `media.upload.commit` with matching SHA-256 digest
- **THEN** the host decrypts and verifies every chunk's AEAD tag and final digest, stores the attachment under the thread's attachment store, and returns a validated `attachmentId`

#### Scenario: Tampered chunk or oversized upload is rejected

- **WHEN** any uploaded chunk fails AES-256-GCM authentication, violates AAD binding (`chunkIndex` or `uploadId` mismatch), or exceeds the host's configured maximum upload size
- **THEN** the host immediately aborts the upload session, discards temporary buffers, and returns a structured error without persisting partial data

### Requirement: Broadened actionToken scope for full-access devices

`RemoteGatewayHttp.ts` and `plugin-remote-gateway` SHALL broaden short-lived single-use `actionToken` authorization for paired devices granted `deviceAccess === "full"` to cover full-cockpit quick actions (tool approval, `ask_question` single-choice submission, turn interrupt/steer, and queued turn dispatch), while preserving single-use consumption, TTL expiration, PoP verification, audit logging, and strict restriction for `chat` or `readonly` devices.

#### Scenario: Full-access device consumes actionToken for quick cockpit action

- **WHEN** a paired device with `deviceAccess === "full"` submits a valid, unexpired `actionToken` over E2EE with a valid PoP signature to approve a tool call or steer an active turn
- **THEN** the host executes the authorized action once, marks the `actionToken` consumed, and records an audit entry without logging the raw token

#### Scenario: Chat-access device or replayed actionToken is denied

- **WHEN** a device with `deviceAccess !== "full"` attempts a full-only quick action, or any device replays an already-consumed or expired `actionToken`
- **THEN** the host MUST reject the request with an authorization error, execute no mutation, and record the rejection in the audit log

### Requirement: Zero-knowledge /v1/remote/ws-tunnel relay and host PoP gate

`infra/cobyte-relay` and `RemoteGatewayHttp.ts` SHALL expose `/v1/remote/ws-tunnel` to forward opaque E2EE binary multiplex frames between paired clients and the PC host across both Relay and LAN direct origins. The relay MUST remain strictly zero-knowledge and enforce route-token and stream quotas. The host MUST authenticate the opening handshake with a `cobyte.req.v1` PoP signature, ±30s timestamp window, fresh nonce, and `deviceAccess === "full"` before opening any multiplexed `rpc` or `pty` channel.

#### Scenario: Full-access device establishes multiplexed RPC and PTY tunnel

- **WHEN** a paired device with `deviceAccess === "full"` connects to `/v1/remote/ws-tunnel` (via Relay or LAN direct) and sends a valid PoP-signed handshake frame within the ±30s window
- **THEN** the host establishes the encrypted multiplex session supporting concurrent `channelId = 0` full-RPC frames (`orchestration.*`, `git.*`, `fs.*`, `scm.*`, `preview.*`, `settings.*`, `controlPlane.*`) and `channelId >= 1` interactive PTY channels (`pty.open`, `pty.input`, `pty.output`, `pty.resize`, `pty.close`)

#### Scenario: Non-full device or invalid PoP handshake is terminated immediately

- **WHEN** a device with `deviceAccess === "chat"`, a revoked device, an expired timestamp outside ±30s, or an invalid ECDSA-P256 PoP signature attempts `/v1/remote/ws-tunnel`
- **THEN** the host MUST close the WebSocket immediately before opening any RPC or PTY channel and write a security audit event

#### Scenario: High-throughput PTY output applies per-channel backpressure

- **WHEN** an active PTY channel (`channelId >= 1`) produces sustained burst stdout exceeding the channel flow-control window
- **THEN** the host throttles only that PTY channel while `channelId = 0` RPC requests, approvals, and keepalives continue flowing without starvation

### Requirement: Zero-intrusion server and seam boundary

All server-side changes for the full-RPC and PTY tunnel SHALL reside within `plugins/plugin-remote-gateway`, `apps/server/src/plugins/{RemoteGatewayHttp.ts,RemoteOrchestration.ts}`, `packages/contracts`, `packages/surface-bridge`, and `infra/cobyte-relay`. The implementation MUST NOT modify `apps/desktop`, desktop `WorkspaceDockShell`, core `Orchestrator`, or add/alter any entry in `seam-ledger.json`.

#### Scenario: Repository seam and telemetry gates run after server tunnel changes

- **WHEN** `node scripts/check-seams.ts --base develop` and `node scripts/check-zero-telemetry.ts` are executed against the branch
- **THEN** both gates pass with zero seam violations, zero reverse-dependency errors, and zero telemetry findings
