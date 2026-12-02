# Zero-VPS Self-Hosting With Cloudflare (Workers Relay, Static PWA & Tunnel)

Host CoByte Remote privately on your own free Cloudflare account with **no VPS, no database, no third-party authentication service, and zero telemetry**.

CoByte's remote stack keeps all decryption keys, pairing fingerprints (6-digit SAS), and device identity private keys strictly on your home PC and paired browser. Application payloads (chat messages, workspace state, and host RPC bodies) are end-to-end encrypted; the relay still observes transport and envelope metadata needed for routing and abuse protection (route bearer token, edge peer IP, request path, HTTP status code, pairing hello device ID and public keys, and compact request device ID and timestamp). `/healthz` and relay-generated error responses never disclose routes, occupancy, or secrets.

## Architecture Overview

```mermaid
flowchart LR
  subgraph Client["Phone or Remote Browser (apps/remote PWA)"]
    UI["Preact UI + WebCrypto E2EE/PoP Worker"]
  end

  subgraph CF["Your Free Cloudflare Account (Zero Payload Storage · Zero Telemetry)"]
    Static["Static PWA Host<br/>Workers Assets / Cloudflare Pages / GitHub Pages"]
    Worker["cobyte-relay-cf Worker<br/>/healthz · /v1/remote/* · /v1/host/connect"]
    DO["RelayHub Durable Object<br/>Yamux v0 Client · Concurrency & Hashed 60s Breaker"]
    Tunnel["Optional: Cloudflare Tunnel (cloudflared)<br/>Direct Allowlist: /remote/* + /v1/remote/*"]
  end

  subgraph Host["Local PC (CoByte Host + builtin.remote-gateway)"]
    GW["Remote Gateway (Default-Off · Local SAS Approval)"]
  end

  Client -->|"1. Load static PWA"| Static
  Client -->|"2a. POST /v1/remote/{exchange,events}<br/>(E2EE Payload + Envelope Metadata + Route Bearer)"| Worker
  Worker --> DO
  GW -->|"Outbound WSS /v1/host/connect<br/>(Yamux Server · Operator Secret)"| DO
  Client -.->|"2b. Alternative: Tunnel Direct Mode"| Tunnel
  Tunnel -.->|"Loopback HTTP (No /api/* exposed)"| GW
```

## Choosing a Zero-VPS Topology

| Topology                                                    | What You Deploy                                                                                                              | Origin Model                                                                      | Best For                                                                                                                |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Mode A · Single Worker With Co-Hosted PWA (Recommended)** | `infra/cobyte-relay-cf` + built `apps/remote/dist` via `[assets]` (or Cloudflare Pages + Workers Route on one custom domain) | **Same origin** (`connect-src 'self'`, zero CORS)                                 | Simplest end-to-end setup with strict HTTP CSP enforcement and zero preflight latency                                   |
| **Mode B · Split-Origin Static Hosting + Workers Relay**    | `infra/cobyte-relay-cf` on `*.workers.dev` + `apps/remote/dist` on `*.pages.dev` or GitHub Pages                             | **Split origin** (explicit `COBYTE_REMOTE_API_ORIGIN` + Worker `ALLOWED_ORIGINS`) | Deploying the Worker via one-click button while serving the static PWA from GitHub Pages or standalone Cloudflare Pages |
| **Mode C · Cloudflare Tunnel Direct Mode (No Relay)**       | Local `cloudflared` daemon exposing only `/remote/*`, `/v1/remote/exchange`, `/v1/remote/events`                             | **Same origin** (host serves `/remote/` directly)                                 | Users who already own a Cloudflare-managed domain and prefer direct host connectivity with zero Worker quota            |

---

## Mode A & B · Deploy the Cloudflare Workers Relay (`infra/cobyte-relay-cf`)

[`infra/cobyte-relay-cf`](../../infra/cobyte-relay-cf/) is a zero-dependency TypeScript implementation of the exact Go relay wire protocol ([`infra/cobyte-relay`](../../infra/cobyte-relay/)). It uses SQLite-backed Durable Objects (`new_sqlite_classes`) for **Cloudflare Workers Free Plan** compatibility, never persisting routes, operator secrets, device keys, or user payloads to Durable Object storage, KV, D1, or R2. Only keepalive alarm timestamps, ephemeral live WebSocket hibernation attachments, and short-lived (60-second) anonymous SHA-256 failure-breaker windows touch Durable Object storage so circuit breakers survive hibernation and self-prune on expiry.

### Step 1: Deploy the Worker

**Option 1 — One-Click Deploy to Cloudflare:**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kaku1210/CoByte/tree/main/infra/cobyte-relay-cf)

**Option 2 — Deploy via Wrangler CLI:**

```sh
cd infra/cobyte-relay-cf
npx wrangler deploy
```

### Step 2: Generate and Configure `COBYTE_RELAY_HOST_TOKEN`

Generate a private random operator secret of **32 to 256 bytes**. Never commit this value to `wrangler.toml`, source control, QR codes, or browser storage.

```sh
# macOS / Linux
openssl rand -base64 48 | tr '+/' '-_' | tr -d '='
```

```powershell
# Windows PowerShell
$bytes = New-Object byte[] 48
[System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
[Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
```

Store the secret on the deployed Worker:

```sh
cd infra/cobyte-relay-cf
npx wrangler secret put COBYTE_RELAY_HOST_TOKEN
```

Or in the Cloudflare Dashboard: **Workers & Pages → `cobyte-relay-cf` → Settings → Variables and Secrets → Add → Secret** (`COBYTE_RELAY_HOST_TOKEN`).

Verify the relay health endpoint (returns only `ok` without leaking routes or host counts):

```sh
curl -i https://<your-worker>.<your-subdomain>.workers.dev/healthz
```

### Step 3: Co-Host `apps/remote` on the Same Worker (Mode A, Recommended)

Serving the static PWA from the same Worker origin keeps `connect-src 'self'` strict, eliminates CORS preflights, and lets CoByte's default pairing link point straight to your Worker URL.

**One-command staging & verification (cross-platform):**

```sh
# Build apps/remote, stage into infra/cobyte-relay-cf/public, verify _headers/CSP/module sandbox,
# precache list, Vite zero-effect manifest, and wrangler.toml (allows missing local Wrangler CLI)
vp run --filter @cobyte/relay-cf verify

# Full co-hosted dry-run including `wrangler deploy --dry-run` (requires Wrangler CLI installed)
vp run --filter @cobyte/relay-cf deploy:dry-run

# Deploy the verified co-hosted bundle directly
vp run --filter @cobyte/relay-cf deploy
```

Or stage manually:

```sh
# 1. Build the static PWA from the repository root
vp run --filter @cobyte/remote build

# 2. Copy the built assets into the Worker's static directory
mkdir -p infra/cobyte-relay-cf/public
cp -r apps/remote/dist/* infra/cobyte-relay-cf/public/
```

Uncomment the `[assets]` block in [`infra/cobyte-relay-cf/wrangler.toml`](../../infra/cobyte-relay-cf/wrangler.toml):

```toml
[assets]
directory = "./public"
binding = "ASSETS"
run_worker_first = true
```

> [!IMPORTANT]
> Keep `run_worker_first = true` enabled so the Worker continues enforcing query-string rejection (`/?token=...` → `400`), dotfile blocking (`/.git/config` → `404`), and exact `Content-Security-Policy` headers (`appPolicy` for the app shell, `framePolicy` with `sandbox allow-scripts` for `/module.html`).

Redeploy:

```sh
cd infra/cobyte-relay-cf
npx wrangler deploy
```

### Step 4: Configure the Local CoByte Host

Set the relay URL and matching operator token in the CoByte host process environment before launching CoByte:

```sh
# macOS / Linux
export COBYTE_REMOTE_RELAY_URL="wss://<your-worker>.<your-subdomain>.workers.dev"
export COBYTE_RELAY_HOST_TOKEN="<same-32-to-256-byte-secret>"
```

```powershell
# Windows PowerShell
$env:COBYTE_REMOTE_RELAY_URL = "wss://<your-worker>.<your-subdomain>.workers.dev"
$env:COBYTE_RELAY_HOST_TOKEN = "<same-32-to-256-byte-secret>"
```

Then on the host desktop app:

1. If you use custom strict Egress Guard allowlists, ensure your Worker hostname is allowed for outbound `wss://` connections from `builtin.remote-gateway`.
2. Open **Control Center → Remote access** and select **Enable remote access**.
3. Select **Pair device**, scan the QR code on your phone (or open the invite link), verify the matching **6-digit SAS code** on both screens, and choose **Read only** or **Conversation**.

---

## Deploying `apps/remote` to Cloudflare Pages or GitHub Pages

### Option 1: Cloudflare Pages + Custom Domain Worker Route (Same Origin)

If you have a domain on Cloudflare DNS (for example `remote.example.com`):

1. Create a Cloudflare Pages project connected to your fork (or upload `apps/remote/dist` directly):
   - **Build command**: `pnpm install --frozen-lockfile && vp run --filter @cobyte/remote build`
   - **Build output directory**: `apps/remote/dist`
   - Cloudflare Pages automatically honors [`apps/remote/public/_headers`](../../apps/remote/public/_headers) (which uses `! Content-Security-Policy` to detach the app CSP before applying `framePolicy` on `/module.html`).
2. Attach custom domain `remote.example.com` to the Pages project.
3. In **Workers & Pages → `cobyte-relay-cf` → Settings → Domains & Routes**, add Worker routes:
   - `remote.example.com/v1/*`
   - `remote.example.com/healthz`
4. Configure your host with:
   - `COBYTE_REMOTE_RELAY_URL="wss://remote.example.com"`
   - `COBYTE_RELAY_HOST_TOKEN="<your-secret>"`
   - Leave `COBYTE_REMOTE_CLIENT_URL` unset (defaults to `https://remote.example.com/`).

### Option 2: Split-Origin Cloudflare Pages (`*.pages.dev`)

When your static PWA is on `https://<project>.pages.dev` and your relay is on `https://<worker>.<subdomain>.workers.dev`:

1. Build `apps/remote` with `COBYTE_REMOTE_API_ORIGIN` set in the Cloudflare Pages build environment:

   ```sh
   COBYTE_REMOTE_API_ORIGIN="https://<worker>.<subdomain>.workers.dev" \
     vp run --filter @cobyte/remote build
   ```

   The Vite build automatically updates `apps/remote/dist/_headers` so `connect-src` allows `'self'` plus that exact HTTPS relay origin while keeping `/module.html` isolated at `connect-src 'none'`.

2. Allowlist the exact Pages origin on the Worker (under `[vars]` in `wrangler.toml` or Cloudflare Dashboard → Variables):

   ```toml
   [vars]
   ALLOWED_ORIGINS = "https://<project>.pages.dev"
   ```

   `cobyte-relay-cf` only emits `Access-Control-Allow-Origin` for exact allowlisted HTTPS origins on `/v1/remote/exchange` and `/v1/remote/events` (never wildcard `*`, never credentials, never on `/v1/host/connect`).

3. Configure your local CoByte host with both URLs:

   ```sh
   export COBYTE_REMOTE_RELAY_URL="wss://<worker>.<subdomain>.workers.dev"
   export COBYTE_REMOTE_CLIENT_URL="https://<project>.pages.dev/"
   export COBYTE_RELAY_HOST_TOKEN="<your-secret>"
   ```

### Option 3: GitHub Pages (`https://<user>.github.io/<repo>/`)

`apps/remote` uses `base: "./"`, relative service-worker scoping, and includes `dist/.nojekyll`, so it works cleanly under any repository subpath.

1. Build with your Workers relay origin pinned:

   ```sh
   COBYTE_REMOTE_API_ORIGIN="https://<worker>.<subdomain>.workers.dev" \
     vp run --filter @cobyte/remote build
   ```

2. Publish `apps/remote/dist/` to GitHub Pages (for example via `actions/upload-pages-artifact` + `actions/deploy-pages` with `path: apps/remote/dist`).
3. Set `ALLOWED_ORIGINS="https://<user>.github.io"` on your `cobyte-relay-cf` Worker (origin only, without the repo subpath).
4. Set `COBYTE_REMOTE_CLIENT_URL="https://<user>.github.io/<repo>/"` alongside `COBYTE_REMOTE_RELAY_URL` and `COBYTE_RELAY_HOST_TOKEN` on your CoByte host.

> [!WARNING]
> Bare GitHub Pages does not parse Cloudflare `_headers` files and cannot send custom HTTP `Content-Security-Policy` headers (`frame-ancestors 'none'` on the app shell and `sandbox allow-scripts` on `/module.html`). For full browser-level CSP isolation, prefer **Cloudflare Workers Static Assets** or **Cloudflare Pages**, or place a Cloudflare custom domain + Response Header Transform Rules in front of GitHub Pages.

---

## Mode C · Optional Cloudflare Tunnel Direct Mode (No Relay)

If you own a Cloudflare-managed domain and want to skip deploying a Worker relay entirely, you can expose **only** the three public encrypted remote routes of your local CoByte host over an outbound [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) tunnel.

### Strict Ingress Allowlist (`~/.cloudflared/config.yml`)

Never expose the entire local CoByte HTTP port (`/*`), because local management routes under `/api/*` must remain strictly loopback-only. Use explicit path rules and a `404` catch-all:

```yaml
tunnel: <your-tunnel-uuid>
credentials-file: /path/to/<your-tunnel-uuid>.json

ingress:
  - hostname: cobyte-remote.example.com
    path: ^/remote(/.*)?$
    service: http://127.0.0.1:3773
  - hostname: cobyte-remote.example.com
    path: ^/v1/remote/exchange$
    service: http://127.0.0.1:3773
  - hostname: cobyte-remote.example.com
    path: ^/v1/remote/events$
    service: http://127.0.0.1:3773
    originRequest:
      disableChunkedEncoding: false
      noHappyEyeballs: false
  - service: http_status:404
```

Replace `3773` with your local CoByte server port (check the active backend port in CoByte desktop settings/logs).

### Cloudflare Zone & Host Settings for Direct Tunnel Mode

1. **Disable caching & buffering on the hostname**: create a Cloudflare Cache Rule for `cobyte-remote.example.com` setting **Bypass cache**, and keep body logging disabled. CoByte sends `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no` so SSE events stream immediately.
2. **Do not enable Cloudflare Access login redirects on `/v1/remote/*`** unless your client can carry Access tokens — `apps/remote` sends `credentials: "omit"` and `redirect: "error"` to prevent CSRF/cookie leakage. Instead, rely on CoByte's built-in ECDH P-256 + dual-SAS pairing + non-extractable ECDSA P-256 PoP device keys, and optionally restrict source countries/IPs with Cloudflare WAF rules.
3. **Configure the host** (leave `COBYTE_REMOTE_RELAY_URL` unset):

   ```sh
   export COBYTE_REMOTE_CLIENT_URL="https://cobyte-remote.example.com/remote/"
   ```

4. Open **Control Center → Remote access → Enable remote access** and pair your device.

---

## Security, Privacy & Free Plan Verification Checklist

- **Minimal ephemeral state, zero payload/route persistence**: `RelayHub` never uses D1, KV, or R2 and never writes routes, tokens, keys, or payloads to `ctx.storage`. Durable Object storage holds only keepalive/pruning alarm timestamps and short-lived (60-second) anonymous SHA-256 failure-breaker counters (which are pruned automatically on expiry); live WebSocket hibernation attachments hold only the public SHA-256 route digest and stream counter while a host socket is open and vanish when the socket closes.
- **Visible metadata vs. E2EE content**: Application payloads (prompts, responses, workspace data, host RPC bodies) are end-to-end encrypted between host and paired browser. The relay still sees transport/envelope metadata required to route and rate-limit traffic: route bearer, edge peer IP, path, HTTP status, pairing hello device ID and public keys, and compact request device ID and timestamp.
- **Zero telemetry**: `[observability] enabled = false` is committed in `infra/cobyte-relay-cf/wrangler.toml`. Keep Logpush and Workers Trace Events disabled in your Cloudflare account.
- **Exact Go relay limits**: 2 MiB max payload (with a 16 MiB isolate-wide aggregate buffer cap), 32 active hosts, 32 concurrent streams/host, 8/peer IP, 6/device hint, 20-second upload + exchange deadline, and a 60-second circuit breaker after 8 failed auth/pairing attempts (`429` with `Retry-After: 60`).
- **Cloudflare Workers Free Plan quotas**:
  - Free accounts include **100,000 requests/day** and SQLite-backed Durable Objects.
  - While idle with **no host connected** and no active 60-second breaker windows, `RelayHub` deletes its alarm and consumes **0 requests**.
  - While a host is connected and idle, the WebSocket Hibernation API sleeps between traffic; the 30-second keepalive alarm detects half-open/dead home PC sockets (~2,880 alarms/day, under 3% of the daily free quota) so reconnecting hosts do not stall on stale `409` routes.
- **Quick smoke checks after deployment**:
  - `GET /healthz` → `200` (`ok`), `Cache-Control: no-store`, `Content-Security-Policy` present.
  - `GET /?token=test` → `400` (query parameters rejected everywhere).
  - `GET /.git/config` → `404` (dotfiles rejected).
  - `GET /module` (and `GET /module.html`, which Cloudflare canonicalizes to `/module`) → final `200` response carries a single `Content-Security-Policy` header containing `sandbox allow-scripts` and `connect-src 'none'`.
  - `POST /v1/remote/exchange` with an invalid bearer token → `401` (switching to `429` with `Retry-After: 60` on the 8th consecutive failure from the same IP).

## Troubleshooting

| Status                               | Meaning                                                                | Resolution                                                                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `503` on `/v1/host/connect`          | `COBYTE_RELAY_HOST_TOKEN` is missing or outside 32–256 bytes           | Run `npx wrangler secret put COBYTE_RELAY_HOST_TOKEN` with a 32–256 byte random token                                                                    |
| `401` on `/v1/host/connect`          | Host `COBYTE_RELAY_HOST_TOKEN` does not match the Worker secret        | Ensure identical secret values on both Worker and local CoByte host (check trailing newlines)                                                            |
| `409` on `/v1/host/connect`          | Same `X-CoByte-Route` digest is still registered from an active socket | Wait up to 45 seconds for keepalive timeout to clear a dropped PC connection, or pause & re-enable remote access on the host to mint a fresh route token |
| `405` on browser `OPTIONS` preflight | Split-origin browser request without matching `ALLOWED_ORIGINS`        | Set `ALLOWED_ORIGINS` on the Worker to the exact HTTPS origin of your Pages site, or switch to same-origin Mode A                                        |
| `429` (`Retry-After: 60`)            | Failure circuit breaker or concurrency cap triggered                   | Wait 60 seconds; verify the host is connected and the pairing link has not expired (60-second invite TTL)                                                |
| `502` on `/v1/remote/*`              | Host disconnected mid-request or returned an invalid HTTP/1.1 frame    | Check local CoByte host connectivity and Control Center → Remote access status                                                                           |
