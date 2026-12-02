# CoByte Relay for Cloudflare Workers

A zero-VPS, zero-knowledge, zero-telemetry Cloudflare Workers + Durable Objects relay with **1:1 wire protocol parity** with the Go relay ([`infra/cobyte-relay`](../cobyte-relay/)).

- **No VPS required**: runs on a free Cloudflare Workers account using SQLite-backed Durable Objects (`new_sqlite_classes`) and the WebSocket Hibernation API.
- **Minimal ephemeral state (zero payload/route persistence)**: active host routes and concurrency counters live in memory (with ephemeral live WebSocket hibernation attachments that disappear on close). No KV, D1, or R2 is used, and routes, tokens, keys, and payloads are never written to `ctx.storage`. Durable Object storage holds only alarm timestamps and 60-second anonymous SHA-256 failure-breaker windows so abuse protection survives hibernation and prunes automatically on expiry.
- **Zero telemetry**: `[observability] enabled = false` in [`wrangler.toml`](./wrangler.toml), no payload logging, no analytics SDKs, and no third-party auth providers.
- **End-to-end encrypted application payloads, visible transport metadata**: acts as a yamux v0 client over binary WebSocket (`/v1/host/connect`) and forwards E2EE envelopes on `POST /v1/remote/exchange` and `POST /v1/remote/events`. Application content remains encrypted end to end, while routing and envelope metadata (route bearer, edge peer IP, path, HTTP status, pairing hello device ID/public keys, and compact request device ID/timestamp) remain visible to the relay.

## One-Click Deploy to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kaku1210/CoByte/tree/main/infra/cobyte-relay-cf)

After the deployment finishes:

1. Generate a private random operator token of **32 to 256 bytes** (keep it out of git, QR codes, browser storage, and logs):

   ```sh
   # macOS / Linux
   openssl rand -base64 48 | tr '+/' '-_' | tr -d '='
   ```

   ```powershell
   # Windows PowerShell
   $b = New-Object byte[] 48
   [System.Security.Cryptography.RandomNumberGenerator]::Fill($b)
   [Convert]::ToBase64String($b).TrimEnd('=').Replace('+','-').Replace('/','_')
   ```

2. Add that secret to your deployed Worker as `COBYTE_RELAY_HOST_TOKEN`:
   - **Dashboard**: Workers & Pages → `cobyte-relay-cf` → Settings → Variables and Secrets → **Add** → Type: **Secret**, Name: `COBYTE_RELAY_HOST_TOKEN`.
   - **CLI**:

     ```sh
     cd infra/cobyte-relay-cf
     npx wrangler secret put COBYTE_RELAY_HOST_TOKEN
     ```

3. Verify the Worker responds on `/healthz`:

   ```sh
   curl https://<your-worker>.<your-subdomain>.workers.dev/healthz
   # ok
   ```

4. Configure your local CoByte host with the **same** secret and your Worker's `wss://` origin:

   ```sh
   export COBYTE_REMOTE_RELAY_URL="wss://<your-worker>.<your-subdomain>.workers.dev"
   export COBYTE_RELAY_HOST_TOKEN="<same-32-to-256-byte-secret>"
   ```

   Open **Control Center → Remote access** on your desktop host and click **Enable remote access**.

## CLI Deployment & Local Development

No npm runtime dependencies are required. From `infra/cobyte-relay-cf/`:

```sh
# Local development (create a local .dev.vars file — never commit it)
printf 'COBYTE_RELAY_HOST_TOKEN=%s\n' "<your-32-to-256-byte-secret>" > .dev.vars
npx wrangler dev

# Deploy directly to your Cloudflare account
npx wrangler deploy
npx wrangler secret put COBYTE_RELAY_HOST_TOKEN
```

## Pairing With the Remote Web / PWA Client (`apps/remote`)

You can pair this relay with [`apps/remote`](../../apps/remote/) in three ways:

1. **Co-hosted on the same Worker (Recommended, single origin)**:
   Run the staging & verification helper from the repository root (or inside `infra/cobyte-relay-cf/`):

   ```sh
   # Build apps/remote, copy dist into infra/cobyte-relay-cf/public, verify _headers/CSP/zero-effect,
   # generate .wrangler/wrangler.cohosted.toml (run_worker_first = true), and validate dry-run
   vp run --filter @cobyte/relay-cf deploy:dry-run

   # Deploy the co-hosted Worker + static PWA in one command
   vp run --filter @cobyte/relay-cf deploy
   ```

   You can also copy `apps/remote/dist/*` into `infra/cobyte-relay-cf/public/` manually, uncomment the `[assets]` block in [`wrangler.toml`](./wrangler.toml) (`run_worker_first = true`), and redeploy with `npx wrangler deploy`. No CORS configuration or `COBYTE_REMOTE_CLIENT_URL` override is needed.

2. **Cloudflare Pages + Workers Route on one custom domain (Same origin)**:
   Deploy `apps/remote/dist` to Cloudflare Pages on `https://remote.example.com`, attach Worker routes for `remote.example.com/v1/*` and `remote.example.com/healthz` pointing to `cobyte-relay-cf`, and set `COBYTE_REMOTE_RELAY_URL=wss://remote.example.com`.
3. **Split-origin static hosting (`*.pages.dev` or GitHub Pages)**:
   Build `apps/remote` with `COBYTE_REMOTE_API_ORIGIN=https://<your-worker>.<your-subdomain>.workers.dev`, configure `ALLOWED_ORIGINS="https://<your-static-origin>"` on this Worker, and set `COBYTE_REMOTE_CLIENT_URL="https://<your-static-origin>/"` on your CoByte host.

See the complete guide in [docs/cobyte/cloudflare-self-hosting.md](../../docs/cobyte/cloudflare-self-hosting.md).

## Protocol Parity With `infra/cobyte-relay`

| Capability               | `infra/cobyte-relay` (Go)                                                                                     | `infra/cobyte-relay-cf` (Workers + DO)                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Host tunnel endpoint     | `GET /v1/host/connect` (binary WS, yamux client)                                                              | `GET /v1/host/connect` (binary WS, yamux v0 client)                                                                                         |
| Host authentication      | Constant-time SHA-256 `Authorization: Bearer` + strict 43-char `X-CoByte-Route` + empty `Origin`              | Identical (`crypto.subtle.timingSafeEqual` + strict base64url check)                                                                        |
| Client endpoints         | `POST /v1/remote/exchange` & `POST /v1/remote/events`                                                         | Identical (plus optional opt-in CORS via `ALLOWED_ORIGINS`)                                                                                 |
| Fixed upstream envelope  | `POST <path> HTTP/1.1`, `Host: remote-gateway`, `Content-Type: application/octet-stream`, `Connection: close` | Identical (strips cookies, credentials, redirects, arbitrary headers)                                                                       |
| Streaming SSE            | Unbuffered HTTP/1.1 chunked forwarding (`text/event-stream`)                                                  | Unbuffered streaming `ChunkedBodyDecoder` + yamux flow control                                                                              |
| Limits & circuit breaker | 2 MiB body, 32 hosts, 32/host, 8/IP, 6/device, 8 failures / 60s (`4096` offender cap)                         | Identical                                                                                                                                   |
| Health check             | `GET /healthz` → `ok\n` (no route/occupancy leaks)                                                            | Identical                                                                                                                                   |
| Static PWA & CSP         | Optional `--static-dir` with `appPolicy` + `framePolicy` for `module.html`                                    | Optional `[assets]` (`run_worker_first = true`) with identical CSP on `/module` and `/module.html`                                          |
| Persistence & telemetry  | Zero disk state, zero telemetry                                                                               | Zero route/key/payload persistence (only alarm timestamps & 60s hashed breaker windows in `ctx.storage`), `[observability] enabled = false` |
