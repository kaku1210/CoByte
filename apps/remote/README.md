# CoByte Remote Web / PWA Client (`@cobyte/remote`)

Lightweight, zero-`effect` Preact PWA (`<= 120 KiB` gzip budget) for pairing a phone or remote browser with one or more local CoByte hosts over end-to-end encrypted WebCrypto transport.

## Capabilities & Security Invariants

- **Multi-host switcher**: Pair multiple CoByte hosts with isolated per-host non-extractable AES-256-GCM vault keys, ECDSA P-256 PoP identities, and namespaced caches; Tier 0 (Private tab) enforces 0-byte persistence and 15-minute inactivity auto-lock.
- **On-demand shared UI modules (`packages/ui-modules/*`)**: `ui.diff-viewer`, `ui.quick-commands`, `ui.media-viewer`, `ui.terminal-lite`, `ui.doc-pdf`, `ui.doc-office`, `ui.math-mermaid`, and `ui.decision-deck` load dynamically only when enabled, pass host Ed25519 signature + SHA-256 dual verification, mount inside an opaque `sandbox="allow-scripts"` iframe (`connect-src 'none'`), and purge cleanly from Cache Storage when disabled.
- **Offline Outbox & Web Push**: Optimistic local bubbles with idempotent `commandId` retry/dedupe indicators (zero blocking reconnect modals), opt-in redacted Web Push subscription bridge (`push.config`/`push.subscribe`/`push.unsubscribe`), and deep-link routing (`?host=&thread=&view=approval&request=`).

## Build Static Output

```sh
# Same-origin build (default: direct host, Cloudflare Tunnel, Go relay --static-dir,
# Workers Static Assets, or Cloudflare Pages + Workers Route on one custom domain)
vp run --filter @cobyte/remote build
```

Production assets are emitted to `apps/remote/dist/` with relative (`./`) asset URLs, [`public/_headers`](./public/_headers) for Cloudflare Pages CSP enforcement, and [`public/.nojekyll`](./public/.nojekyll) for GitHub Pages compatibility.

### Optional Split-Origin Build (GitHub Pages or Standalone `*.pages.dev`)

When hosting `apps/remote/dist/` on a separate origin from your Cloudflare Workers relay (`infra/cobyte-relay-cf`), pin the exact HTTPS relay origin at build time:

```sh
COBYTE_REMOTE_API_ORIGIN="https://<your-worker>.<your-subdomain>.workers.dev" \
  vp run --filter @cobyte/remote build
```

This build pins the relay origin into the dedicated Web Worker (`remote.worker.ts`) and updates `dist/_headers` so `connect-src` allows only `'self'` plus that exact relay origin (keeping `/module.html` locked at `connect-src 'none'`). On the Worker, set `ALLOWED_ORIGINS` to your static hosting origin.

## Static Hosting Targets

### Cloudflare Pages (Recommended)

- **Root directory**: repository root (workspace packages `@cobyte/plugin-ui-renderer` and `@cobyte/surface-bridge` are resolved locally).
- **Build command**: `pnpm install --frozen-lockfile && vp run --filter @cobyte/remote build`
- **Build output directory**: `apps/remote/dist`
- **Security headers**: `dist/_headers` is applied automatically by Cloudflare Pages, setting `frame-ancestors 'none'` on the app shell and detaching (`! Content-Security-Policy`) to apply `sandbox allow-scripts` + `connect-src 'none'` on `/module.html`.
- **Same-origin relay binding**: Attach a custom domain (for example `remote.example.com`) to the Pages project and bind Worker routes `remote.example.com/v1/*` and `remote.example.com/healthz` to `cobyte-relay-cf`. Leave `COBYTE_REMOTE_API_ORIGIN` unset for zero-CORS, same-origin operation.

### GitHub Pages

- All asset, worker, iframe, manifest, and service-worker URLs resolve relative to `./`, so repository subpaths such as `https://<user>.github.io/<repo>/` work out of the box.
- `dist/.nojekyll` prevents Jekyll from processing static output.
- Build with `COBYTE_REMOTE_API_ORIGIN="https://<your-worker>.<your-subdomain>.workers.dev"`, set `ALLOWED_ORIGINS="https://<user>.github.io"` on `cobyte-relay-cf`, and set `COBYTE_REMOTE_CLIENT_URL="https://<user>.github.io/<repo>/"` on your CoByte host.
- **CSP note**: Bare GitHub Pages does not process `_headers`. For full HTTP CSP enforcement (`frame-ancestors` and `sandbox` headers on `/module.html`), prefer Cloudflare Pages or Cloudflare Workers Static Assets, or front your GitHub Pages custom domain with Cloudflare.

### Optional Cloudflare Tunnel Direct Mode (No Relay)

If you prefer not to run a relay at all, expose your local CoByte host directly via `cloudflared` and allowlist **only** the three remote paths (`/remote/*`, `/v1/remote/exchange`, `/v1/remote/events`) while returning `404` for everything else so `/api/*` remains strictly loopback-only. Set `COBYTE_REMOTE_CLIENT_URL="https://<your-tunnel-host>/remote/"` on the host.

See [docs/cobyte/cloudflare-self-hosting.md](../../docs/cobyte/cloudflare-self-hosting.md) for complete setup guides, `cloudflared` ingress templates, and verification steps.
