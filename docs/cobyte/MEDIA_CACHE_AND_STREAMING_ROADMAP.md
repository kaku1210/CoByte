# Timeline Loading, Remote Media Previews & Persistent Local Cache

This document records the shipped Phase 1 improvements for CoByte's timeline history loading, remote media delivery, and external tunnel diagnostics, alongside the Phase 2 roadmap for full-file persistent local media caching (large videos and full-resolution assets).

---

## 1. Shipped Baseline (Phase 1)

### 1.1 Seamless Timeline History Loading

- **Scroll-to-top automatic loading**: `apps/web/src/components/chat/MessagesTimeline.tsx` + `apps/web/src/components/chat/timelineAutoLoad.ts` automatically trigger `onLoadEarlier()` when the user scrolls within `400px` of the top of a scrollable timeline or when folded turns leave the viewport unfilled, while preserving reading position (`maintainVisibleContentPosition`) and pausing automatically on errors (keeping the manual button for retry).
- **Longer retention & remote-friendly timeout**:
  - `THREAD_SNAPSHOT_IDLE_TTL_MS` increased from `5 min` to `30 min` (`packages/client-runtime/src/state/threadRetention.ts`) so switching threads does not evict expanded history quickly.
  - `DEFAULT_THREAD_HISTORY_TIMEOUT_MS` increased from `6s` to `20s` (`packages/client-runtime/src/state/threadHistoryHttp.ts`) to prevent premature timeouts over high-latency external tunnels.

### 1.2 Server-Side Media Previews & Cacheable Signed URLs

- **Signed URL token bucketing**: `apps/server/src/assets/AssetAccess.ts` buckets `expiresAt` into 30-minute windows for immutable `attachment` and `tool-output-image` assets so reloads and reconnects reuse the exact same URL path and hit browser HTTP cache.
- **On-demand image thumbnails (`?variant=thumb&w=480|960`)**: `apps/server/src/assets/MediaPreviewCache.ts` + `apps/server/src/http.ts` generate EXIF-rotated WebP previews via `sharp` (skipping files `<= 64 KiB`, SVGs, and animated GIFs) and cache them under `<stateDir>/cache/media-previews` (256 MiB / 2,000-file LRU cap) with `ETag` + `304 Not Modified`.
- **On-demand video posters (`?variant=poster`)**: Extracts a single scaled poster frame via `ffmpeg` (bounded to 2 concurrent jobs, cached as WebP/JPEG) and returns `404` fast if `ffmpeg` is unavailable so timeline cards never pull raw video streams just to render thumbnails.
- **Zero eager video streaming in timeline**: `apps/web/src/components/media/MediaVideoPlayer.tsx` renders lightweight `<img>` posters for clickable timeline cards (`onOpen`) and sets `preload="none"` with `poster` on inline chat videos until the user clicks Play. Full-resolution images and full video playback remain intact inside `ExpandedImageDialog`.

### 1.3 Client-Side Persistent Local Cache (Phase 1: Remote Previews)

- `apps/web/src/assets/localMediaCache.ts` persists received remote image thumbnails and video posters (up to `10 MiB` per item, `120 MiB` / `300` entries LRU) in browser `Cache Storage` (`cobyte-remote-media-v1`), keyed by logical identity `(environmentId, variant, attachmentId | path + fileRevision)`.
- Because the cache key is independent of signed URL tokens, received remote assets render instantaneously from local disk across token rotations, reloads, and restarts with zero tunnel round-trips.
- Loopback hosts (`127.0.0.1` / `localhost` / `::1`) bypass `Cache Storage` to avoid duplicating local files.

### 1.4 External Tunnel Diagnostics & Tuning (Non-Tailscale)

- `apps/server/src/tunnel/ExternalTunnelService.ts` detects localized Windows Defender `PUA:Win32/FRProxy` blocks (`Access is denied` / `拒绝访问`), configures `transport.poolCount = 4` in generated `frpc.toml`, and sets `Compression=no` + fast AEAD ciphers (`aes128-gcm@openssh.com,chacha20-poly1305@openssh.com`) in generated SSH fallback scripts.

---

## 2. Phase 2 Roadmap — Full Local Media Persistence & Caching

Items deliberately deferred from Phase 1 to keep scope minimal and safe, tracked here for future implementation:

### 2.1 Large Video & Full-Resolution Persistent Local Cache

Current browser `Cache Storage` handles thumbnails, video posters, and images up to `10 MiB`. Large remote videos (e.g., 20–100 MiB MP4 files) and full-resolution lightbox images should persist locally once downloaded so re-watching or seeking does not re-traverse an external tunnel:

- **Desktop (Electron)**:
  - Store downloaded remote blobs under `~/.cobyte/userdata/cache/remote-media/<environmentId>/<sha256>` with a JSON/SQLite index tracking `(cacheKey, mimeType, sizeBytes, lastAccessedAt)`.
  - Serve cached files via a dedicated local Electron protocol or loopback media cache endpoint supporting HTTP `Range` (`206 Partial Content`) so `<video>` seeking works locally at disk speed.
  - Configurable LRU cap (default `1 GiB` or `2 GiB`), automatic cleanup on startup and idle.
- **Web / Mobile Browser**:
  - Use Origin Private File System (**OPFS**) or chunked IndexedDB storage for full-resolution originals and progressive video downloads when `navigator.storage.estimate()` reports sufficient quota.
  - Stream download progress into the UI while teeing chunks directly into local storage so the first playback both plays and populates the cache in a single transfer.

### 2.2 Progressive Lightbox Upgrade & Batch Asset URL Minting

- **Progressive lightbox preview**: When clicking a timeline image, render the already-cached local thumbnail immediately in `ExpandedImageDialog` while fetching the full-resolution original in the background (and caching the full-res original locally once loaded).
- **Batch `assets.createUrls` RPC**: Add an optional batched WS RPC method to mint signed URLs for all visible media in a message or viewport in a single round-trip rather than 1 RPC per asset (currently capped at `ASSET_URL_MAX_IN_FLIGHT = 6`).

### 2.3 Cache Controls & Observability in Settings

- Display current local remote-media cache usage (entry count and disk size) under **Settings → Storage**.
- Provide a one-click **Clear remote media cache** action and an optional maximum cache size selector.

### 2.4 PUA-Free Multiplexed External Tunnel Transport (Non-Tailscale)

- Because Windows Defender frequently flags third-party `frpc.exe` binaries as `PUA:Win32/FRProxy` (forcing slow single-connection OpenSSH fallback), evaluate replacing `frpc` with a signed or built-in multiplexed reverse tunnel (e.g., HTTP/2 / QUIC / Yamux-over-WebSocket reverse proxy directly compatible with Caddy on self-hosted VPSes) without requiring Tailscale P2P.
