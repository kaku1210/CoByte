# CoByte Internal Release Relay

Self-hosted, zero-dependency Node.js 22+ relay service for CoByte's protected **Internal** desktop update channel.

- **Zero external npm dependencies**: runs directly on `node:22+` built-in modules.
- **GitHub Actions OIDC-only CI authentication**: production CI routes (`PUT /staging/*`, `PUT /promote/*`) strictly require GitHub Actions RS256 OIDC tokens verified against GitHub's JWKS endpoint with `iss`, `aud`, `repository`, exact full `job_workflow_ref`/`workflow_ref` (pinned to `@refs/heads/<default-branch>`), `run_id`, required 40-char `sha` (`workflowSha`), and optional `environment` claim checks, plus required `.provenance.json` (`authMode` + workflow tuple) continuity and per-target `desktop-build-info.json` cross-checks (`platform`, `arch`, `sourceBranch`, `sourceRevision`, `databaseMigration`). Mixed or static CI token configs are rejected at startup unless isolated local-test mode (`INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY=true`) is explicitly enabled with zero OIDC configuration.
- **Zero plaintext tokens on disk or in server config**: operators store only SHA-256 hex digests (`INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S`, `INTERNAL_RELAY_ADMIN_TOKEN_SHA256`); desktop clients exchange an enrollment token for a 32-byte device token, and only SHA-256 hashes are persisted in `devices.json` with zero tokens written to `audit.ndjson`.
- **Mandatory 6-target release matrix**: production relays always require all 6 desktop targets (`darwin/arm64`, `darwin/x64`, `linux/x64`, `linux/arm64`, `win32/x64`, `win32/arm64`) before `PUT /promote/:runId` succeeds and reject reduced target subsets at startup.
- **Interrupted promotions**: Startup and authenticated retries check the sealed manifest against the active target requirements before advancing the pointer. Before sealing, the relay atomically binds the verified version and source revision to the staging provenance and retains it alongside the promoted record. Recovery and confirmation require matching staging provenance, seal, and release metadata under the active CI configuration. A run interrupted before installing its release directory needs an authenticated retry to validate its staged artifacts. An incompatible pending release stays sealed. The current manifest, pointer state, and promotion ledger each reserve a published version. Once a pointer is active, all promotions, retries, and confirmations require its current manifest and verifiable installed release evidence. The relay checks shared release fields, owner records, target coverage, and installed artifact sizes and digests. For new releases, installed metadata, staging provenance, the pending seal, and both settlement records carry format version 2 and the same whole-manifest SHA-256 digest. Installed v2 metadata retains the bound manifest. Recovery and delayed confirmation verify the exact installed download file set, including sidecars such as update YAML and blockmaps, against its sizes and digests. Confirmation checks the requested version even after a newer version becomes current. The first provenance binding stores the chosen build timestamp so an interrupted retry can reproduce the digest while rechecking staged files. Before advancing a stale pointer, recovery checks the installed metadata and available owner records for both versions against the recorded owners and seal sequence allocations. If these checks fail, startup records the rejection and HTTP promotion requests return 409 with `staging_provenance_mismatch`. The manifest, pointer state, pending seals, and outstanding acknowledgments stay intact. When the installed release metadata and the other run's promotion records agree on ownership, a competing promotion produces a persistent conflict record and HTTP 409 with `code: "version_already_published"` on matching retries.
- **Fail-closed download security**: rejects query strings (`400`), strips cookies/redirects, returns `Cache-Control: private, no-store`, supports `HEAD` and HTTP `Range` (`206 Partial Content`), and serves all downloads from the same origin as `internal.json`.

---

## 1. Generate Token Digests and Start the Relay

Generate strong random tokens locally and persist **only the SHA-256 hex digests** in server configuration (give the raw enrollment token directly to authorized clients once; keep the raw admin token only in your personal password manager):

```bash
node -e "const c=require('crypto'),t=c.randomBytes(32).toString('base64url');console.log('TOKEN (give to client once):',t,'\nSHA256 (put in server config):',c.createHash('sha256').update(t).digest('hex'))"
```

Run the command once for an enrollment token (`INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S`, comma-separated for rotation) and optionally a second time for an admin revocation token (`INTERNAL_RELAY_ADMIN_TOKEN_SHA256`).

### Option A: Docker Compose + Caddy TLS

1. Create an `.env` file alongside `docker-compose.yml` containing **only SHA-256 digests** (never plaintext tokens):

   ```dotenv
   INTERNAL_RELAY_PUBLIC_BASE_URL=https://updates-internal.example.com
   INTERNAL_RELAY_GITHUB_REPOSITORY=kaku1210/CoByte
   INTERNAL_RELAY_OIDC_AUDIENCE=cobyte-internal-release
   INTERNAL_RELAY_BUILD_ENVIRONMENT=desktop-internal-build
   INTERNAL_RELAY_PUBLISH_ENVIRONMENT=desktop-internal-publish
   INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S=<sha256-hex-of-enrollment-token>
   INTERNAL_RELAY_ADMIN_TOKEN_SHA256=<sha256-hex-of-admin-token>
   ```

2. Start the relay bound to loopback (`127.0.0.1:8788`):

   ```bash
   docker compose up -d --build
   curl -fsS http://127.0.0.1:8788/healthz
   ```

3. Configure Caddy using [`Caddyfile.example`](./Caddyfile.example) so HTTPS terminates at Caddy and forwards to `127.0.0.1:8788`.

   > **Security warning**: Never configure `file_server` against the relay's `/data` directory. Every request to `/internal.json` and `/downloads/*` must pass through `server.mjs` so device token authentication and revocation are enforced.

### Option B: systemd + Caddy TLS

1. Copy `server.mjs` to `/opt/cobyte-internal-release-relay/server.mjs` and create a dedicated service user (`cobyte-relay`) with data directory `/var/lib/cobyte-internal-release-relay`.
2. Write `/etc/cobyte-internal-release-relay.env` (`chmod 600`) with the environment variables above plus:

   ```dotenv
   INTERNAL_RELAY_HOST=127.0.0.1
   INTERNAL_RELAY_PORT=8788
   INTERNAL_RELAY_DATA_DIR=/var/lib/cobyte-internal-release-relay
   ```

3. Install and enable [`systemd/cobyte-internal-relay.service`](./systemd/cobyte-internal-relay.service):

   ```bash
   sudo cp systemd/cobyte-internal-relay.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now cobyte-internal-relay
   ```

---

## 2. Configure GitHub Environments and Repository Variables

In GitHub (**Settings → Environments** and **Settings → Secrets and variables → Actions**):

1. Create GitHub Environments matching `.github/workflows/release.yml`:
   - `desktop-beta-build`
   - `desktop-internal-build`
   - `desktop-internal-publish`
   - **Recommended protection rules**: configure **Required Reviewers** on **both** `desktop-internal-build` (when signing secrets are stored there) and `desktop-internal-publish`, and restrict `desktop-beta-build` / `desktop-internal-build` deployment branches to protected branches (`main`, `develop`, `release/*`). `release.yml` also enforces in `resolve_branch_build` that untrusted branches never enter signing environments and instead run an isolated unsigned build with `publish_feed=false`.
2. Set the unified repository (or environment) **Variable**:
   - `COBYTE_INTERNAL_RELEASE_URL` = `https://updates-internal.example.com`
   - The workflows automatically derive `COBYTE_DESKTOP_INTERNAL_UPDATE_URL` and `COBYTE_DESKTOP_INTERNAL_UPDATE_FEED_URL` (`https://updates-internal.example.com/internal.json`) unless explicit overrides are set.
3. Code-signing **Secrets** (required whenever `publish_feed=true` publishes to online Beta or Internal feeds so signed Stable clients do not reject unsigned Windows/macOS installers; omit or set `publish_feed=false` for isolated unsigned workflow-artifact smoke builds):
   - macOS: `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, plus optional `APPLE_TEAM_ID` (var) and `MACOS_PROVISIONING_PROFILE` (secret).
   - Windows: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`.

---

## 3. Enroll a Desktop Client

1. Open CoByte Desktop → **Settings → About → Update Channel → Internal**.
2. Enter the relay URL (`https://updates-internal.example.com`) if not already embedded in `app-update.yml`, and paste the one-time enrollment token whose SHA-256 digest is configured in `INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S`.
3. CoByte calls `POST /v1/devices/register`, encrypts the returned `deviceToken` with Electron `safeStorage`, and immediately checks `GET /internal.json`.
4. To revoke a device later, remove registration inside CoByte (calls `POST /v1/devices/revoke` with the device's own token) or revoke remotely using the admin token whose SHA-256 digest is configured in `INTERNAL_RELAY_ADMIN_TOKEN_SHA256`:

   ```bash
   curl -fsS -X POST https://updates-internal.example.com/v1/devices/revoke \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"deviceId":"<device-id>"}'
   ```

---

## 4. Trigger Releases Across All 3 Channels

- **Stable**: Push a version tag `vX.Y.Z` on `main`, or dispatch `.github/workflows/release.yml` on `main` with `channel=stable` and `version=X.Y.Z`.
- **Beta**: Dispatch `.github/workflows/release.yml` from `main` with `channel=beta` and `source_branch=<branch>` (for example `develop`). Publishes a GitHub prerelease and updates `update-feed/beta.json`.
- **Internal**: Dispatch `.github/workflows/release.yml` from `main` with `channel=internal` and `source_branch=<branch>`. Stages installers and `desktop-build-info.json` to `PUT /staging/:runId/:target/:fileName` using GitHub OIDC and promotes them via `PUT /promote/:runId`.

---

## Environment Variable Reference

| Variable                                  | Default                                                  | Description                                                                                                      |
| ----------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `INTERNAL_RELAY_HOST`                     | `127.0.0.1`                                              | Listen host address                                                                                              |
| `INTERNAL_RELAY_PORT`                     | `8788`                                                   | Listen TCP port                                                                                                  |
| `INTERNAL_RELAY_DATA_DIR`                 | `./data`                                                 | Persistent storage for `staging/`, `releases/`, `current/`, `devices.json`, `audit.ndjson`                       |
| `INTERNAL_RELAY_PUBLIC_BASE_URL`          | _(required)_                                             | External HTTPS origin used in `internal.json` download URLs and `relayOrigin`                                    |
| `INTERNAL_RELAY_GITHUB_REPOSITORY`        | `""`                                                     | Authorized GitHub `owner/repo` claim for OIDC tokens                                                             |
| `INTERNAL_RELAY_GITHUB_DEFAULT_BRANCH`    | `main`                                                   | Default branch pinned when constructing the expected OIDC workflow ref (`@refs/heads/<branch>`)                  |
| `INTERNAL_RELAY_GITHUB_WORKFLOW_REF`      | `<repo>/.github/workflows/release.yml@refs/heads/<main>` | Exact authorized full `job_workflow_ref` / `workflow_ref` claim for OIDC tokens                                  |
| `INTERNAL_RELAY_GITHUB_WORKFLOW`          | `""`                                                     | Legacy workflow path override (normalized to exact `@refs/heads/<default-branch>` when `@` is omitted)           |
| `INTERNAL_RELAY_OIDC_JWKS_URL`            | GitHub JWKS URL                                          | OIDC JWKS endpoint URL                                                                                           |
| `INTERNAL_RELAY_OIDC_ISSUER`              | GitHub OIDC issuer                                       | Expected JWT `iss` claim                                                                                         |
| `INTERNAL_RELAY_OIDC_AUDIENCE`            | `cobyte-internal-release`                                | Expected JWT `aud` claim                                                                                         |
| `INTERNAL_RELAY_BUILD_ENVIRONMENT`        | `""`                                                     | Optional required `environment` claim for `PUT /staging/*`                                                       |
| `INTERNAL_RELAY_PUBLISH_ENVIRONMENT`      | `""`                                                     | Optional required `environment` claim for `PUT /promote/*`                                                       |
| `INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S` | `""`                                                     | Comma-separated 64-char hex SHA-256 digests (`sha256:` prefix optional) of enrollment tokens for device register |
| `INTERNAL_RELAY_ADMIN_TOKEN_SHA256`       | `""`                                                     | Optional 64-char hex SHA-256 digest of the admin bearer token for revoking any device                            |
| `INTERNAL_RELAY_DEVICE_TTL_DAYS`          | `90`                                                     | Device token lifetime in days (`0` or `none` disables expiry)                                                    |
| `INTERNAL_RELAY_MAX_UPLOAD_BYTES`         | `1073741824`                                             | Max single artifact upload size in bytes (1 GiB)                                                                 |

> **Production invariants**:
>
> - Production CI routes are strictly **OIDC-only**. Setting `INTERNAL_RELAY_CI_TOKEN_SHA256` in production or alongside any OIDC configuration causes startup to fail. Static CI token auth is permitted only in isolated local test runs that set `INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY=true` with zero OIDC environment variables.
> - Production promotion always enforces the full 6-target desktop matrix (`darwin/arm64`, `darwin/x64`, `linux/x64`, `linux/arm64`, `win32/x64`, `win32/arm64`). Any `INTERNAL_RELAY_REQUIRED_TARGETS` override omitting one or more targets is rejected at startup.
