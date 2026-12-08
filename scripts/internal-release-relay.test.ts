// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off globalTimers:off -- End-to-end relay tests spawn the standalone Node.js relay and mock OIDC JWKS server.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, assert, describe, it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";

interface MockOidcFixture {
  readonly jwksUrl: string;
  readonly issuer: string;
  readonly audience: string;
  readonly signJwt: (
    claims: Record<string, unknown>,
    headerOverrides?: Record<string, unknown>,
  ) => string;
  readonly close: () => Promise<void>;
}

interface RelayProcessFixture {
  readonly baseUrl: string;
  readonly publicBaseUrl: string;
  readonly dataDir: string;
  readonly close: () => Promise<void>;
}

const activeCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const cleanup = activeCleanups.pop();
    if (cleanup) {
      await cleanup();
    }
  }
});

async function startMockOidcServer(): Promise<MockOidcFixture> {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "test-oidc-key-1";
  const jwk = {
    ...publicKey.export({ format: "jwk" }),
    kid,
    use: "sig",
    alg: "RS256",
  };
  const jwksPayload = JSON.stringify({ keys: [jwk] });

  const server = NodeHttp.createServer((req, res) => {
    if (req.url === "/.well-known/jwks") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(jwksPayload),
      });
      res.end(jwksPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected mock OIDC server to listen on a TCP port.");
  }
  const port = address.port;
  const issuer = "https://token.actions.githubusercontent.com";
  const audience = "cobyte-internal-release";

  const signJwt = (
    claims: Record<string, unknown>,
    headerOverrides: Record<string, unknown> = {},
  ) => {
    // oxlint-disable-next-line cobyte/no-wall-clock-in-tests -- Spawned relay verifies JWT timestamps against OS clock.
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", kid, ...headerOverrides };
    const payload = {
      iss: issuer,
      aud: audience,
      sub: "repo:kaku1210/CoByte:environment:desktop-internal-build",
      repository: "kaku1210/CoByte",
      job_workflow_ref: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main",
      iat: nowSec,
      nbf: nowSec - 5,
      exp: nowSec + 300,
      ...claims,
    };
    const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = NodeCrypto.sign(
      "RSA-SHA256",
      Buffer.from(signingInput, "ascii"),
      privateKey,
    ).toString("base64url");
    return `${signingInput}.${signature}`;
  };

  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  activeCleanups.push(close);

  return {
    jwksUrl: `http://127.0.0.1:${port}/.well-known/jwks`,
    issuer,
    audience,
    signJwt,
    close,
  };
}

async function startRelayProcess(options: {
  readonly jwksUrl: string;
  readonly issuer: string;
  readonly audience: string;
  readonly enrollmentToken: string;
  readonly adminToken: string;
  readonly publicBaseUrl?: string;
}): Promise<RelayProcessFixture> {
  const dataDir = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "cobyte-internal-relay-test-"),
  );
  const publicBaseUrl = options.publicBaseUrl ?? "https://updates-internal.example.com";
  const scriptPath = NodePath.resolve(
    import.meta.dirname,
    "../infra/internal-release-relay/server.mjs",
  );

  const enrollmentTokenSha256 = NodeCrypto.createHash("sha256")
    .update(options.enrollmentToken, "utf8")
    .digest("hex");
  const adminTokenSha256 = NodeCrypto.createHash("sha256")
    .update(options.adminToken, "utf8")
    .digest("hex");

  const child: NodeChildProcess.ChildProcess = NodeChildProcess.spawn(
    process.execPath,
    [scriptPath],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        INTERNAL_RELAY_HOST: "127.0.0.1",
        INTERNAL_RELAY_PORT: "0",
        INTERNAL_RELAY_DATA_DIR: dataDir,
        INTERNAL_RELAY_PUBLIC_BASE_URL: publicBaseUrl,
        INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S: `sha256:${enrollmentTokenSha256}`,
        INTERNAL_RELAY_ADMIN_TOKEN_SHA256: adminTokenSha256,
        INTERNAL_RELAY_OIDC_JWKS_URL: options.jwksUrl,
        INTERNAL_RELAY_OIDC_ISSUER: options.issuer,
        INTERNAL_RELAY_OIDC_AUDIENCE: options.audience,
        INTERNAL_RELAY_GITHUB_REPOSITORY: "kaku1210/CoByte",
        INTERNAL_RELAY_BUILD_ENVIRONMENT: "desktop-internal-build",
        INTERNAL_RELAY_PUBLISH_ENVIRONMENT: "desktop-internal-publish",
        INTERNAL_RELAY_DEVICE_TTL_DAYS: "30",
      },
    },
  );

  const baseUrl = await new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    // oxlint-disable-next-line cobyte/no-real-time-wait-in-tests -- Guard subprocess startup against hangs.
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for relay startup.\nstdout=${stdout}\nstderr=${stderr}`));
    }, 10_000);

    const onExit = (code: number | null) => {
      clearTimeout(timer);
      reject(
        new Error(`Relay exited early with code ${code}.\nstdout=${stdout}\nstderr=${stderr}`),
      );
    };

    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", onExit);

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const match = /Listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (match?.[1]) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(match[1]);
      }
    });
  });

  const close = async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        // oxlint-disable-next-line cobyte/no-real-time-wait-in-tests -- Escalate to SIGKILL if child ignores SIGTERM.
        const timeout = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(timeout);
          resolve();
        });
      });
    }
    await NodeFSP.rm(dataDir, { recursive: true, force: true });
  };
  activeCleanups.push(close);

  return { baseUrl, publicBaseUrl, dataDir, close };
}

interface RequiredMatrixTargetSpec {
  readonly target: string;
  readonly platform: "darwin" | "linux" | "win32";
  readonly arch: "arm64" | "x64";
  readonly fileName: (version: string) => string;
  readonly defaultPayload: string;
}

const DEFAULT_REQUIRED_MATRIX_TARGETS: ReadonlyArray<RequiredMatrixTargetSpec> = [
  {
    target: "mac-arm64",
    platform: "darwin",
    arch: "arm64",
    fileName: (version) => `CoByte-${version}-arm64.zip`,
    defaultPayload: "PK-COBYTE-MAC-ARM64-ZIP-PAYLOAD",
  },
  {
    target: "mac-x64",
    platform: "darwin",
    arch: "x64",
    fileName: (version) => `CoByte-${version}-x64.zip`,
    defaultPayload: "PK-COBYTE-MAC-X64-ZIP-PAYLOAD",
  },
  {
    target: "linux-x64",
    platform: "linux",
    arch: "x64",
    fileName: (version) => `CoByte-${version}-x64.AppImage`,
    defaultPayload: "ELF-COBYTE-LINUX-X64-APPIMAGE-PAYLOAD",
  },
  {
    target: "linux-arm64",
    platform: "linux",
    arch: "arm64",
    fileName: (version) => `CoByte-${version}-arm64.AppImage`,
    defaultPayload: "ELF-COBYTE-LINUX-ARM64-APPIMAGE-PAYLOAD",
  },
  {
    target: "win-x64",
    platform: "win32",
    arch: "x64",
    fileName: (version) => `CoByte-${version}-x64.exe`,
    defaultPayload: "MZ-COBYTE-WIN-X64-INSTALLER-PAYLOAD",
  },
  {
    target: "win-arm64",
    platform: "win32",
    arch: "arm64",
    fileName: (version) => `CoByte-${version}-arm64.exe`,
    defaultPayload: "MZ-COBYTE-WIN-ARM64-INSTALLER-PAYLOAD",
  },
];

async function stageRequiredMatrix(options: {
  readonly baseUrl: string;
  readonly runId: string;
  readonly buildJwt: string;
  readonly version: string;
  readonly sourceBranch?: string;
  readonly sourceRevision: string;
  readonly databaseMigration: number;
  readonly buildTimestamp?: string | null;
  readonly omitTargets?: ReadonlyArray<string>;
  readonly targetOverrides?: Readonly<
    Record<
      string,
      {
        readonly fileName?: string;
        readonly payload?: Buffer<ArrayBuffer>;
        readonly extraFiles?: ReadonlyArray<{
          readonly fileName: string;
          readonly body: Buffer<ArrayBuffer>;
        }>;
      }
    >
  >;
}): Promise<void> {
  const omitSet = new Set(options.omitTargets ?? []);
  const sourceBranch = options.sourceBranch ?? "develop";
  const buildTimestamp =
    options.buildTimestamp === undefined ? "2026-12-08T06:00:00.000Z" : options.buildTimestamp;
  for (const spec of DEFAULT_REQUIRED_MATRIX_TARGETS) {
    if (omitSet.has(spec.target)) continue;
    const override = options.targetOverrides?.[spec.target];
    const fileName = override?.fileName ?? spec.fileName(options.version);
    const payload =
      override?.payload ?? Buffer.from(`${spec.defaultPayload}-${options.version}`, "utf8");
    const files: Array<{ readonly name: string; readonly body: Buffer<ArrayBuffer> | string }> = [
      { name: fileName, body: payload },
      ...(override?.extraFiles ?? []).map((extra) => ({
        name: extra.fileName,
        body: extra.body,
      })),
      {
        name: "desktop-build-info.json",
        body: JSON.stringify({
          artifactVersion: options.version,
          channel: "internal",
          sourceBranch,
          sourceRevision: options.sourceRevision,
          ...(buildTimestamp === null ? {} : { buildTimestamp }),
          platform: spec.platform,
          arch: spec.arch,
          databaseMigration: options.databaseMigration,
        }),
      },
    ];
    for (const file of files) {
      const res = await fetch(
        `${options.baseUrl}/staging/${options.runId}/${spec.target}/${encodeURIComponent(file.name)}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${options.buildJwt}` },
          body: file.body,
        },
      );
      assert.equal(res.status, 201, `staging failed for ${spec.target}/${file.name}`);
    }
  }
}

describe("internal-release-relay end-to-end", () => {
  it("enforces OIDC JWT verification, promotes multi-platform releases, registers/revokes devices, and serves Range downloads without storing plaintext tokens", async () => {
    const oidc = await startMockOidcServer();
    const enrollmentToken = "enroll-secret-token-rotation-v1";
    const adminToken = "admin-secret-token-v1";
    const relay = await startRelayProcess({
      jwksUrl: oidc.jwksUrl,
      issuer: oidc.issuer,
      audience: oidc.audience,
      enrollmentToken,
      adminToken,
    });

    // 1. Health check
    const health = await fetch(`${relay.baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.deepStrictEqual(await health.json(), { ok: true });

    // 2. Negative OIDC checks (wrong repository, expired token, wrong audience, wrong environment)
    const wrongRepoJwt = oidc.signJwt({
      repository: "attacker/CoByte",
      environment: "desktop-internal-build",
    });
    const wrongRepoRes = await fetch(`${relay.baseUrl}/staging/run-99/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${wrongRepoJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(wrongRepoRes.status, 403);

    const expiredJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      // oxlint-disable-next-line cobyte/no-wall-clock-in-tests -- Compute an unambiguously expired OIDC exp claim.
      exp: Math.floor(Date.now() / 1000) - 3600,
    });
    const expiredRes = await fetch(`${relay.baseUrl}/staging/run-99/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${expiredJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(expiredRes.status, 401);

    const wrongAudJwt = oidc.signJwt({
      aud: "wrong-audience",
      environment: "desktop-internal-build",
    });
    const wrongAudRes = await fetch(`${relay.baseUrl}/staging/run-99/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${wrongAudJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(wrongAudRes.status, 403);

    const wrongEnvJwt = oidc.signJwt({
      environment: "desktop-beta-build",
      run_id: "99",
    });
    const wrongEnvRes = await fetch(`${relay.baseUrl}/staging/99/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${wrongEnvJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(wrongEnvRes.status, 403);

    const wrongWorkflowJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: "99",
      sha: "1".repeat(40),
      job_workflow_ref: "kaku1210/CoByte/.github/workflows/ci.yml@refs/heads/main",
    });
    const wrongWorkflowRes = await fetch(`${relay.baseUrl}/staging/99/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${wrongWorkflowJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(wrongWorkflowRes.status, 403);

    // Reject untrusted workflow branch ref even for release.yml (must match @refs/heads/main)
    const untrustedWorkflowBranchJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: "99",
      sha: "1".repeat(40),
      job_workflow_ref: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/feature-x",
    });
    const untrustedWorkflowBranchRes = await fetch(`${relay.baseUrl}/staging/99/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${untrustedWorkflowBranchJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(untrustedWorkflowBranchRes.status, 403);

    // Reject missing or non-40-hex OIDC sha claim
    const missingShaJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: "99",
    });
    const missingShaRes = await fetch(`${relay.baseUrl}/staging/99/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${missingShaJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(missingShaRes.status, 403);

    const invalidShaJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: "99",
      sha: "not-a-sha",
    });
    const invalidShaRes = await fetch(`${relay.baseUrl}/staging/99/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${invalidShaJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(invalidShaRes.status, 403);

    // OIDC token for run_id=999 cannot write to /staging/123 or promote /promote/123
    const mismatchedRunBuildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: "999",
      sha: "1".repeat(40),
    });
    const wrongRunStageRes = await fetch(`${relay.baseUrl}/staging/123/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${mismatchedRunBuildJwt}` },
      body: Buffer.from("bad"),
    });
    assert.equal(wrongRunStageRes.status, 403);

    const mismatchedRunPublishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: "999",
      sha: "1".repeat(40),
    });
    const wrongRunPromoteRes = await fetch(`${relay.baseUrl}/promote/123`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${mismatchedRunPublishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "0.1.9-internal.20261208.123",
        sourceBranch: "develop",
        sourceRevision: "2".repeat(40),
      }),
    });
    assert.equal(wrongRunPromoteRes.status, 403);

    // 3. Stage win, mac, and linux binaries using default-branch workflow_dispatch OIDC workflowSha
    //    (main = 1111...) that differs from the checked-out develop sourceRevision (2222...).
    const workflowSha = "1".repeat(40);
    const sourceRevision = "2".repeat(40);
    const version = "0.1.9-internal.20261208.42";
    const runId = "42";
    const databaseMigration = 124;
    const buildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runId,
      sha: workflowSha,
    });

    // Reject path traversal attempts
    const traversalRes = await fetch(
      `${relay.baseUrl}/staging/${runId}/win-x64/${encodeURIComponent("../escape.exe")}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${buildJwt}` },
        body: Buffer.from("nope"),
      },
    );
    assert.equal(traversalRes.status, 400);

    const winPayload = Buffer.from("MZ-COBYTE-WIN-INSTALLER-PAYLOAD-0123456789ABCDEF");
    const winArm64Payload = Buffer.from("MZ-COBYTE-WIN-ARM64-INSTALLER-PAYLOAD-0123456789ABCDEF");
    const macZipPayload = Buffer.from("PK-COBYTE-MAC-ZIP-PAYLOAD-0123456789ABCDEF");
    const macDmgPayload = Buffer.from("DMG-COBYTE-MAC-INSTALLER-PAYLOAD-0123456789");
    const linuxAppImagePayload = Buffer.from("ELF-COBYTE-LINUX-APPIMAGE-PAYLOAD-0123456789");
    const makeBuildInfo = (overrides: Record<string, unknown>) =>
      Buffer.from(
        JSON.stringify({
          artifactVersion: version,
          sourceBranch: "develop",
          sourceRevision,
          channel: "internal",
          databaseMigration,
          buildTimestamp: "2026-12-08T06:00:00.000Z",
          ...overrides,
        }),
      );

    await stageRequiredMatrix({
      baseUrl: relay.baseUrl,
      runId,
      buildJwt,
      version,
      sourceRevision,
      databaseMigration,
      targetOverrides: {
        "win-x64": { fileName: `CoByte-${version}-x64.exe`, payload: winPayload },
        "win-arm64": { fileName: `CoByte-${version}-arm64.exe`, payload: winArm64Payload },
        "mac-arm64": {
          fileName: `CoByte-${version}-arm64.zip`,
          payload: macZipPayload,
          extraFiles: [{ fileName: `CoByte-${version}-arm64.dmg`, body: macDmgPayload }],
        },
        "linux-x64": { fileName: "CoByte-internal-x64.AppImage", payload: linuxAppImagePayload },
      },
    });

    // Reject conflicting OIDC workflowSha writes into the same runId staging directory
    const conflictingShaJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runId,
      sha: "f".repeat(40),
    });
    const conflictingShaRes = await fetch(`${relay.baseUrl}/staging/${runId}/win-x64/poison.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${conflictingShaJwt}` },
      body: Buffer.from("poison"),
    });
    assert.equal(conflictingShaRes.status, 409);

    // 4. Promote fails with build-environment JWT, mismatched workflowSha, or mismatched staged metadata
    const promoteWrongEnv = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${buildJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision,
        databaseMigration,
      }),
    });
    assert.equal(promoteWrongEnv.status, 403);

    const publishWrongWorkflowShaJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId,
      sha: "9".repeat(40),
    });
    const promoteWrongWorkflowSha = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishWrongWorkflowShaJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision,
        databaseMigration,
      }),
    });
    assert.equal(promoteWrongWorkflowSha.status, 409);

    const publishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId,
      sha: workflowSha,
    });

    const promoteWrongSourceRevision = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision: "b".repeat(40),
        databaseMigration,
      }),
    });
    assert.equal(promoteWrongSourceRevision.status, 409);

    const promoteWrongVersion = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "0.1.9-internal.20261208.999",
        sourceBranch: "develop",
        sourceRevision,
        databaseMigration,
      }),
    });
    assert.equal(promoteWrongVersion.status, 409);

    // Promote run 42 with TWO DISTINCT SHAs (workflowSha = 1111..., sourceRevision = 2222...) -> 200
    const promoteRes = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision,
        releaseNotes: "Branch `develop` (2222222): test internal build",
      }),
    });
    assert.equal(promoteRes.status, 200);
    const promoteBody = (await promoteRes.json()) as {
      ok: boolean;
      version: string;
      artifactCount: number;
    };
    assert.equal(promoteBody.ok, true);
    assert.equal(promoteBody.version, version);
    // mac .dmg is stored for manual download, while artifacts[] lists the 6 required updater targets
    assert.equal(promoteBody.artifactCount, 6);

    const currentManifestFile = NodePath.join(relay.dataDir, "current", "internal.json");
    const baselineManifestRaw = await NodeFSP.readFile(currentManifestFile, "utf8");

    // 4b. Negative per-target provenance checks must reject with 409 and leave current/internal.json untouched
    const stageAndTryPromote = async (
      testRunId: string,
      files: ReadonlyArray<{
        readonly target: string;
        readonly file: string;
        readonly body: Buffer<ArrayBuffer>;
      }>,
      options?: {
        readonly deleteProvenance?: boolean;
        readonly promoteBodyOverrides?: Record<string, unknown>;
      },
    ) => {
      const testBuildJwt = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: testRunId,
        sha: workflowSha,
      });
      const testPublishJwt = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: testRunId,
        sha: workflowSha,
      });
      for (const entry of files) {
        const res = await fetch(
          `${relay.baseUrl}/staging/${testRunId}/${entry.target}/${encodeURIComponent(entry.file)}`,
          {
            method: "PUT",
            headers: { authorization: `Bearer ${testBuildJwt}` },
            body: entry.body,
          },
        );
        assert.equal(res.status, 201);
      }
      if (options?.deleteProvenance) {
        await NodeFSP.rm(NodePath.join(relay.dataDir, "staging", testRunId, ".provenance.json"));
      }
      const res = await fetch(`${relay.baseUrl}/promote/${testRunId}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${testPublishJwt}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: "0.1.9-internal.20261208.999",
          sourceBranch: "develop",
          sourceRevision,
          databaseMigration,
          ...options?.promoteBodyOverrides,
        }),
      });
      assert.equal(
        await NodeFSP.readFile(currentManifestFile, "utf8"),
        baselineManifestRaw,
        `rejected promote for run ${testRunId} must not modify current/internal.json`,
      );
      return res.status;
    };

    const nextVersion = "0.1.9-internal.20261208.999";
    // Missing .provenance.json -> 409
    assert.equal(
      await stageAndTryPromote(
        "43",
        [
          { target: "win-x64", file: `CoByte-${nextVersion}-x64.exe`, body: winPayload },
          {
            target: "win-x64",
            file: "desktop-build-info.json",
            body: makeBuildInfo({ artifactVersion: nextVersion, platform: "win32", arch: "x64" }),
          },
        ],
        { deleteProvenance: true },
      ),
      409,
    );

    // One target missing desktop-build-info.json -> 409
    assert.equal(
      await stageAndTryPromote("44", [
        { target: "win-x64", file: `CoByte-${nextVersion}-x64.exe`, body: winPayload },
        {
          target: "win-x64",
          file: "desktop-build-info.json",
          body: makeBuildInfo({ artifactVersion: nextVersion, platform: "win32", arch: "x64" }),
        },
        { target: "mac-arm64", file: `CoByte-${nextVersion}-arm64.zip`, body: macZipPayload },
      ]),
      409,
    );

    // Mismatched platform/arch in desktop-build-info.json -> 409
    assert.equal(
      await stageAndTryPromote("45", [
        { target: "win-x64", file: `CoByte-${nextVersion}-x64.exe`, body: winPayload },
        {
          target: "win-x64",
          file: "desktop-build-info.json",
          body: makeBuildInfo({ artifactVersion: nextVersion, platform: "darwin", arch: "arm64" }),
        },
      ]),
      409,
    );

    // Mismatched sourceRevision in desktop-build-info.json -> 409
    assert.equal(
      await stageAndTryPromote("46", [
        { target: "win-x64", file: `CoByte-${nextVersion}-x64.exe`, body: winPayload },
        {
          target: "win-x64",
          file: "desktop-build-info.json",
          body: makeBuildInfo({
            artifactVersion: nextVersion,
            platform: "win32",
            arch: "x64",
            sourceRevision: "c".repeat(40),
          }),
        },
      ]),
      409,
    );

    // Mismatched databaseMigration across targets -> 409
    assert.equal(
      await stageAndTryPromote("47", [
        { target: "win-x64", file: `CoByte-${nextVersion}-x64.exe`, body: winPayload },
        {
          target: "win-x64",
          file: "desktop-build-info.json",
          body: makeBuildInfo({
            artifactVersion: nextVersion,
            platform: "win32",
            arch: "x64",
            databaseMigration: 124,
          }),
        },
        { target: "mac-arm64", file: `CoByte-${nextVersion}-arm64.zip`, body: macZipPayload },
        {
          target: "mac-arm64",
          file: "desktop-build-info.json",
          body: makeBuildInfo({
            artifactVersion: nextVersion,
            platform: "darwin",
            arch: "arm64",
            databaseMigration: 125,
          }),
        },
      ]),
      409,
    );

    // Extra target with ONLY auxiliary files (.yml/.blockmap) and NO desktop-build-info.json -> 409
    // and zero files copied into releases/<nextVersion>.
    assert.equal(
      await stageAndTryPromote("48", [
        { target: "win-x64", file: `CoByte-${nextVersion}-x64.exe`, body: winPayload },
        {
          target: "win-x64",
          file: "desktop-build-info.json",
          body: makeBuildInfo({
            artifactVersion: nextVersion,
            platform: "win32",
            arch: "x64",
            databaseMigration,
          }),
        },
        {
          target: "linux-x64",
          file: "internal-linux.yml",
          body: Buffer.from(`version: ${nextVersion}\n`),
        },
        {
          target: "linux-x64",
          file: `CoByte-${nextVersion}-x64.AppImage.blockmap`,
          body: Buffer.from("aux-blockmap"),
        },
      ]),
      409,
    );
    const rejectedReleaseExists = await NodeFSP.stat(
      NodePath.join(relay.dataDir, "releases", nextVersion),
    ).then(
      () => true,
      () => false,
    );
    assert.isFalse(rejectedReleaseExists);

    // Extra target with desktop-build-info.json but ONLY auxiliary files (no primary installer) -> 409
    assert.equal(
      await stageAndTryPromote("49", [
        { target: "win-x64", file: `CoByte-${nextVersion}-x64.exe`, body: winPayload },
        {
          target: "win-x64",
          file: "desktop-build-info.json",
          body: makeBuildInfo({
            artifactVersion: nextVersion,
            platform: "win32",
            arch: "x64",
            databaseMigration,
          }),
        },
        {
          target: "linux-x64",
          file: "desktop-build-info.json",
          body: makeBuildInfo({
            artifactVersion: nextVersion,
            platform: "linux",
            arch: "x64",
            databaseMigration,
          }),
        },
        {
          target: "linux-x64",
          file: "internal-linux.yml",
          body: Buffer.from(`version: ${nextVersion}\n`),
        },
      ]),
      409,
    );

    // Unexpected non-directory file directly inside staging/<runId>/ -> 409
    const unexpectedRunId = "50";
    const unexpectedBuildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: unexpectedRunId,
      sha: workflowSha,
    });
    const unexpectedPublishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: unexpectedRunId,
      sha: workflowSha,
    });
    for (const entry of [
      { target: "win-x64", file: `CoByte-${nextVersion}-x64.exe`, body: winPayload },
      {
        target: "win-x64",
        file: "desktop-build-info.json",
        body: makeBuildInfo({
          artifactVersion: nextVersion,
          platform: "win32",
          arch: "x64",
          databaseMigration,
        }),
      },
    ]) {
      const res = await fetch(
        `${relay.baseUrl}/staging/${unexpectedRunId}/${entry.target}/${encodeURIComponent(entry.file)}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${unexpectedBuildJwt}` },
          body: entry.body,
        },
      );
      assert.equal(res.status, 201);
    }
    await NodeFSP.writeFile(
      NodePath.join(relay.dataDir, "staging", unexpectedRunId, "stray-file.txt"),
      "stray",
    );
    const unexpectedEntryRes = await fetch(`${relay.baseUrl}/promote/${unexpectedRunId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${unexpectedPublishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: nextVersion,
        sourceBranch: "develop",
        sourceRevision,
        databaseMigration,
      }),
    });
    assert.equal(unexpectedEntryRes.status, 409);
    assert.equal(await NodeFSP.readFile(currentManifestFile, "utf8"), baselineManifestRaw);

    // 5. Device registration: reject bad enrollment token, succeed with valid token
    const badRegister = await fetch(`${relay.baseUrl}/v1/devices/register`, {
      method: "POST",
      headers: {
        authorization: "Bearer wrong-enrollment-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceId: "dev-win-1",
        deviceName: "Workstation",
        platform: "win32",
        arch: "x64",
        appVersion: "0.1.8",
      }),
    });
    assert.equal(badRegister.status, 401);

    const registerRes = await fetch(`${relay.baseUrl}/v1/devices/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollmentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceId: "dev-win-1",
        deviceName: "Workstation",
        platform: "win32",
        arch: "x64",
        appVersion: "0.1.8",
      }),
    });
    assert.equal(registerRes.status, 200);
    const registration = (await registerRes.json()) as {
      deviceId: string;
      deviceToken: string;
      registeredAt: string;
      expiresAt: string | null;
      relayOrigin: string;
    };
    assert.equal(registration.deviceId, "dev-win-1");
    assert.isString(registration.deviceToken);
    assert.isAbove(registration.deviceToken.length, 30);
    assert.equal(registration.relayOrigin, relay.publicBaseUrl);
    assert.isNotNull(registration.expiresAt);

    // Verify ZERO plaintext tokens exist in devices.json or audit.ndjson
    const devicesRaw = await NodeFSP.readFile(NodePath.join(relay.dataDir, "devices.json"), "utf8");
    const auditRaw = await NodeFSP.readFile(NodePath.join(relay.dataDir, "audit.ndjson"), "utf8");
    for (const secret of [
      registration.deviceToken,
      enrollmentToken,
      adminToken,
      buildJwt,
      publishJwt,
    ]) {
      assert.notInclude(devicesRaw, secret);
      assert.notInclude(auditRaw, secret);
    }

    // 6. Manifest retrieval: unauthenticated -> 401, query string -> 400, valid -> 200
    const unauthManifest = await fetch(`${relay.baseUrl}/internal.json`);
    assert.equal(unauthManifest.status, 401);

    const queryManifest = await fetch(`${relay.baseUrl}/internal.json?foo=1`, {
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    assert.equal(queryManifest.status, 400);

    const manifestRes = await fetch(`${relay.baseUrl}/internal.json`, {
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers.get("cache-control"), "private, no-store");
    assert.equal(manifestRes.headers.get("x-content-type-options"), "nosniff");
    assert.isNull(manifestRes.headers.get("set-cookie"));
    assert.isNull(manifestRes.headers.get("location"));

    const manifest = (await manifestRes.json()) as {
      channel: string;
      channelVisibility: string;
      version: string;
      sourceBranch: string;
      sourceRevision: string;
      buildTimestamp: string;
      databaseMigration?: number;
      releaseNotes?: string;
      artifacts: Array<{
        platform: string;
        arch: string;
        url: string;
        sha256: string;
        sha512: string;
        size: number;
      }>;
    };
    assert.equal(manifest.channel, "internal");
    assert.equal(manifest.channelVisibility, "protected");
    assert.equal(manifest.version, version);
    assert.equal(manifest.sourceBranch, "develop");
    assert.equal(manifest.sourceRevision, sourceRevision);
    assert.equal(manifest.buildTimestamp, "2026-12-08T06:00:00.000Z");
    assert.equal(manifest.databaseMigration, databaseMigration);
    assert.include(manifest.releaseNotes ?? "", "test internal build");

    const winArtifact = manifest.artifacts.find(
      (entry) => entry.platform === "win32" && entry.arch === "x64",
    );
    if (!winArtifact) {
      throw new Error("Expected win32/x64 artifact in promoted internal.json manifest.");
    }
    const winUrl = new URL(winArtifact.url);
    assert.equal(winUrl.origin, relay.publicBaseUrl);
    assert.equal(winUrl.search, "");
    assert.match(winArtifact.sha256, /^[a-f0-9]{64}$/);
    assert.match(winArtifact.sha512, /^[A-Za-z0-9+/]{86}==$/);
    assert.equal(
      winArtifact.sha256,
      NodeCrypto.createHash("sha256").update(winPayload).digest("hex"),
    );
    assert.equal(
      winArtifact.sha512,
      NodeCrypto.createHash("sha512").update(winPayload).digest("base64"),
    );
    assert.equal(winArtifact.size, winPayload.length);

    // 7. Full download, HEAD, and Range: bytes=0-15 (206 Partial Content) + 416
    const headRes = await fetch(`${relay.baseUrl}${winUrl.pathname}`, {
      method: "HEAD",
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("accept-ranges"), "bytes");
    assert.equal(headRes.headers.get("content-length"), String(winPayload.length));
    assert.equal(headRes.headers.get("cache-control"), "private, no-store");

    const fullDownloadRes = await fetch(`${relay.baseUrl}${winUrl.pathname}`, {
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    assert.equal(fullDownloadRes.status, 200);
    const fullBytes = Buffer.from(await fullDownloadRes.arrayBuffer());
    assert.deepStrictEqual(fullBytes, winPayload);
    assert.equal(
      NodeCrypto.createHash("sha256").update(fullBytes).digest("hex"),
      winArtifact.sha256,
    );

    const rangeRes = await fetch(`${relay.baseUrl}${winUrl.pathname}`, {
      headers: {
        authorization: `Bearer ${registration.deviceToken}`,
        range: "bytes=0-15",
      },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-15/${winPayload.length}`);
    assert.equal(rangeRes.headers.get("content-length"), "16");
    const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
    assert.deepStrictEqual(rangeBytes, winPayload.subarray(0, 16));

    const badRangeRes = await fetch(`${relay.baseUrl}${winUrl.pathname}`, {
      headers: {
        authorization: `Bearer ${registration.deviceToken}`,
        range: "bytes=999999-",
      },
    });
    assert.equal(badRangeRes.status, 416);

    // 8. Revoke device and confirm subsequent manifest & download calls are rejected
    const revokeRes = await fetch(`${relay.baseUrl}/v1/devices/revoke`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${registration.deviceToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ deviceId: "dev-win-1" }),
    });
    assert.equal(revokeRes.status, 200);
    assert.deepStrictEqual(await revokeRes.json(), { revoked: true, deviceId: "dev-win-1" });

    const afterRevokeManifest = await fetch(`${relay.baseUrl}/internal.json`, {
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    assert.equal(afterRevokeManifest.status, 403);

    const afterRevokeDownload = await fetch(`${relay.baseUrl}${winUrl.pathname}`, {
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    assert.equal(afterRevokeDownload.status, 403);

    // Verify admin revocation works via SHA-256 digest config (INTERNAL_RELAY_ADMIN_TOKEN_SHA256)
    const registerSecondRes = await fetch(`${relay.baseUrl}/v1/devices/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollmentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceId: "dev-win-2",
        deviceName: "Workstation 2",
        platform: "win32",
        arch: "x64",
        appVersion: "0.1.8",
      }),
    });
    assert.equal(registerSecondRes.status, 200);
    const adminRevokeRes = await fetch(`${relay.baseUrl}/v1/devices/revoke`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ deviceId: "dev-win-2" }),
    });
    assert.equal(adminRevokeRes.status, 200);
    assert.deepStrictEqual(await adminRevokeRes.json(), { revoked: true, deviceId: "dev-win-2" });

    // 9. Verify a valid multi-target cross-branch (workflowSha != sourceRevision) promote still
    // succeeds (200) after earlier rejected runs.
    const followUpRunId = "51";
    const followUpVersion = "0.1.10-internal.20261208.51";
    const followUpSourceRevision = "3".repeat(40);
    const followUpBuildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: followUpRunId,
      sha: workflowSha,
    });
    const followUpPublishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: followUpRunId,
      sha: workflowSha,
    });
    await stageRequiredMatrix({
      baseUrl: relay.baseUrl,
      runId: followUpRunId,
      buildJwt: followUpBuildJwt,
      version: followUpVersion,
      sourceRevision: followUpSourceRevision,
      databaseMigration,
      targetOverrides: {
        "win-x64": { fileName: `CoByte-${followUpVersion}-x64.exe`, payload: winPayload },
        "linux-x64": { fileName: "CoByte-internal-x64.AppImage", payload: linuxAppImagePayload },
      },
    });
    const followUpPromoteRes = await fetch(`${relay.baseUrl}/promote/${followUpRunId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${followUpPublishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: followUpVersion,
        sourceBranch: "develop",
        sourceRevision: followUpSourceRevision,
        databaseMigration,
      }),
    });
    assert.equal(followUpPromoteRes.status, 200);
    const followUpPromoteBody = (await followUpPromoteRes.json()) as {
      ok: boolean;
      version: string;
      artifactCount: number;
    };
    assert.equal(followUpPromoteBody.ok, true);
    assert.equal(followUpPromoteBody.version, followUpVersion);
    assert.equal(followUpPromoteBody.artifactCount, 6);

    // Re-verify audit log still has zero plaintext tokens after full lifecycle
    const finalAuditRaw = await NodeFSP.readFile(
      NodePath.join(relay.dataDir, "audit.ndjson"),
      "utf8",
    );
    for (const secret of [
      registration.deviceToken,
      enrollmentToken,
      adminToken,
      buildJwt,
      publishJwt,
    ]) {
      assert.notInclude(finalAuditRaw, secret);
    }
  });

  it("rejects plaintext token environment variables on startup", async () => {
    const scriptPath = NodePath.resolve(
      import.meta.dirname,
      "../infra/internal-release-relay/server.mjs",
    );
    const result = await new Promise<{ readonly code: number | null; readonly stderr: string }>(
      (resolve, reject) => {
        const child = NodeChildProcess.spawn(process.execPath, [scriptPath], {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            INTERNAL_RELAY_PUBLIC_BASE_URL: "https://updates-internal.example.com",
            INTERNAL_RELAY_ENROLLMENT_TOKEN: "plaintext-should-fail",
          },
        });
        let stderr = "";
        child.once("error", reject);
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.once("exit", (code) => resolve({ code, stderr }));
      },
    );
    assert.notEqual(result.code, 0);
    assert.include(result.stderr, "INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S");
  });

  it("serializes staging and promotion per runId and rejects overlapping or post-promote staging mutations", async () => {
    const oidc = await startMockOidcServer();
    const enrollmentToken = "enroll-concurrency-token-1";
    const relay = await startRelayProcess({
      jwksUrl: oidc.jwksUrl,
      issuer: oidc.issuer,
      audience: oidc.audience,
      enrollmentToken,
      adminToken: "admin-concurrency-token-1",
    });

    const runId = "77";
    const version = "0.1.11-internal.20261208.77";
    const sourceRevision = "7".repeat(40);
    const databaseMigration = 91;
    const installerFile = `CoByte-${version}-x64.exe`;
    const originalPayload = Buffer.alloc(1024 * 1024, 0x41);
    const tamperedPayload = Buffer.alloc(1024 * 1024, 0x5a);

    const buildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runId,
      sha: sourceRevision,
    });
    const publishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId,
      sha: sourceRevision,
    });

    // Stage the full required matrix with the validated win-x64 installer payload.
    await stageRequiredMatrix({
      baseUrl: relay.baseUrl,
      runId,
      buildJwt,
      version,
      sourceRevision,
      databaseMigration,
      buildTimestamp: "2026-12-08T07:00:00.000Z",
      targetOverrides: {
        "win-x64": { fileName: installerFile, payload: originalPayload },
      },
    });

    const regRes = await fetch(`${relay.baseUrl}/v1/devices/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollmentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceId: "dev-concurrency-1",
        deviceName: "Concurrency Runner",
        platform: "win32",
        arch: "x64",
        appVersion: "0.1.9",
      }),
    });
    assert.equal(regRes.status, 200);
    const registration = (await regRes.json()) as { deviceToken: string };

    // Start a streaming staging replacement that overlaps PUT /promote/:runId.
    const relayUrl = new URL(relay.baseUrl);
    const incomingDir = NodePath.join(relay.dataDir, "tmp", "staging-incoming");
    let finishOverlappingRequest!: () => void;
    const overlappingUploadPromise = new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = NodeHttp.request(
          {
            hostname: relayUrl.hostname,
            port: Number(relayUrl.port),
            path: `/staging/${runId}/win-x64/${encodeURIComponent(installerFile)}`,
            method: "PUT",
            headers: {
              authorization: `Bearer ${buildJwt}`,
              "content-length": String(tamperedPayload.length),
            },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk: Buffer) => {
              body += chunk.toString("utf8");
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.write(tamperedPayload.subarray(0, 64 * 1024));
        finishOverlappingRequest = () => {
          req.end(tamperedPayload.subarray(64 * 1024));
        };
      },
    );

    // Wait until the overlapping staging request is actively writing into staging-incoming.
    await expect
      .poll(async () => (await NodeFSP.readdir(incomingDir).catch(() => [])).length, {
        timeout: 5_000,
      })
      .toBeGreaterThan(0);

    // Trigger promotion while the overlapping staging upload is actively streaming into
    // staging-incoming. Promotion must validate and publish originalPayload without waiting on
    // or being corrupted by the in-flight replacement, then seal the run so the late upload
    // fails with 409 when it attempts to commit under the per-runId lock.
    const promoteRes = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision,
        databaseMigration,
      }),
    });
    assert.equal(promoteRes.status, 200);

    finishOverlappingRequest();
    const overlappingRes = await overlappingUploadPromise;
    assert.equal(overlappingRes.status, 409);

    // Post-promote staging replacement and duplicate promote must both be rejected with 409.
    const postPromoteStageRes = await fetch(
      `${relay.baseUrl}/staging/${runId}/win-x64/${encodeURIComponent(installerFile)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${buildJwt}` },
        body: tamperedPayload,
      },
    );
    assert.equal(postPromoteStageRes.status, 409);

    const duplicatePromoteRes = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision,
        databaseMigration,
      }),
    });
    assert.equal(duplicatePromoteRes.status, 409);

    // Verify staging seal exists and no temporary incoming upload files leaked.
    const sealStat = await NodeFSP.stat(
      NodePath.join(relay.dataDir, "staging", runId, ".promoted.json"),
    );
    assert.isTrue(sealStat.isFile());
    const remainingIncoming = await NodeFSP.readdir(incomingDir).catch(() => []);
    assert.deepStrictEqual(remainingIncoming, []);

    // Verify published internal.json digests and downloaded bytes strictly match originalPayload.
    const manifestRes = await fetch(`${relay.baseUrl}/internal.json`, {
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    assert.equal(manifestRes.status, 200);
    const manifest = (await manifestRes.json()) as {
      version: string;
      artifacts: Array<{
        platform: string;
        arch: string;
        url: string;
        sha256: string;
        sha512: string;
        size: number;
      }>;
    };
    assert.equal(manifest.version, version);
    const artifact = manifest.artifacts.find(
      (entry) => entry.platform === "win32" && entry.arch === "x64",
    );
    if (!artifact) {
      throw new Error("Expected win32/x64 artifact in published internal.json.");
    }
    const expectedSha256 = NodeCrypto.createHash("sha256").update(originalPayload).digest("hex");
    const expectedSha512 = NodeCrypto.createHash("sha512").update(originalPayload).digest("base64");
    assert.equal(artifact.sha256, expectedSha256);
    assert.equal(artifact.sha512, expectedSha512);
    assert.equal(artifact.size, originalPayload.length);

    const downloadRes = await fetch(`${relay.baseUrl}${new URL(artifact.url).pathname}`, {
      headers: { authorization: `Bearer ${registration.deviceToken}` },
    });
    assert.equal(downloadRes.status, 200);
    const downloadedBytes = Buffer.from(await downloadRes.arrayBuffer());
    assert.deepStrictEqual(downloadedBytes, originalPayload);
    assert.equal(
      NodeCrypto.createHash("sha256").update(downloadedBytes).digest("hex"),
      artifact.sha256,
    );
  });

  it("seals staging before publishing current/internal.json and deterministically recovers across mid-commit failures and restarts", async () => {
    const oidc = await startMockOidcServer();
    const enrollmentToken = "enroll-crash-recovery-token-1";
    const adminToken = "admin-crash-recovery-token-1";
    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r6-3-"));
    activeCleanups.push(async () => {
      await NodeFSP.rm(dataDir, { recursive: true, force: true });
    });

    const relayModuleUrl = NodeURL.pathToFileURL(
      NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
    ).href;
    const relayModule = (await import(relayModuleUrl)) as {
      startRelayServer: (
        config: Record<string, unknown>,
        options?: {
          hooks?: {
            onBeforeFinalizePromotedSeal?: (ctx: {
              runId: string;
              version: string;
              recovery: boolean;
            }) => Promise<void> | void;
          };
        },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

    const baseConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [sha256(enrollmentToken)],
      adminTokenSha256: sha256(adminToken),
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    };

    const runId1 = "88";
    const version1 = "0.1.12-internal.20261208.88";
    const sourceRevision1 = "8".repeat(40);
    const databaseMigration1 = 95;
    const installerFile1 = `CoByte-${version1}-x64.exe`;
    const payload1 = Buffer.from("MZ-original-crash-recovery-binary-v1", "utf8");
    const tamperedPayload = Buffer.from("MZ-tampered-after-publish", "utf8");

    const buildJwt1 = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runId1,
      sha: sourceRevision1,
    });
    const publishJwt1 = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId1,
      sha: sourceRevision1,
    });

    // Server #1 injects a crash/failure right AFTER current/internal.json is swapped
    // and BEFORE staging/<runId>/.promoted.json is written.
    let shouldFailFinalize = true;
    const server1 = await relayModule.startRelayServer(baseConfig, {
      hooks: {
        onBeforeFinalizePromotedSeal: () => {
          if (shouldFailFinalize) {
            throw new Error("simulated crash before .promoted.json finalize");
          }
        },
      },
    });
    let server1Closed = false;
    activeCleanups.push(async () => {
      if (!server1Closed) {
        server1Closed = true;
        await server1.close();
      }
    });

    const stageFiles = async (
      baseUrl: string,
      runId: string,
      buildJwt: string,
      version: string,
      sourceRevision: string,
      databaseMigration: number,
      installerFile: string,
      payload: Buffer<ArrayBuffer>,
    ) => {
      await stageRequiredMatrix({
        baseUrl,
        runId,
        buildJwt,
        version,
        sourceRevision,
        databaseMigration,
        buildTimestamp: "2026-12-08T08:00:00.000Z",
        targetOverrides: {
          "win-x64": { fileName: installerFile, payload },
        },
      });
    };

    await stageFiles(
      server1.url,
      runId1,
      buildJwt1,
      version1,
      sourceRevision1,
      databaseMigration1,
      installerFile1,
      payload1,
    );

    const crashedPromoteRes = await fetch(`${server1.url}/promote/${runId1}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: version1,
        sourceBranch: "develop",
        sourceRevision: sourceRevision1,
        databaseMigration: databaseMigration1,
      }),
    });
    assert.equal(crashedPromoteRes.status, 500);

    // Verify current/internal.json was already published, .promoting.json + .release-meta.json
    // exist, and .promoted.json has NOT been written yet.
    const publishedManifestAfterCrash = JSON.parse(
      await NodeFSP.readFile(NodePath.join(dataDir, "current", "internal.json"), "utf8"),
    ) as {
      version: string;
      artifacts: Array<{ platform: string; arch: string; sha256: string }>;
    };
    assert.equal(publishedManifestAfterCrash.version, version1);
    assert.equal(
      publishedManifestAfterCrash.artifacts.find(
        (entry) => entry.platform === "win32" && entry.arch === "x64",
      )?.sha256,
      NodeCrypto.createHash("sha256").update(payload1).digest("hex"),
    );
    assert.isTrue(
      (await NodeFSP.stat(NodePath.join(dataDir, "staging", runId1, ".promoting.json"))).isFile(),
    );
    assert.isTrue(
      (
        await NodeFSP.stat(NodePath.join(dataDir, "releases", version1, ".release-meta.json"))
      ).isFile(),
    );
    let promotedExistsBeforeRecovery = true;
    try {
      await NodeFSP.stat(NodePath.join(dataDir, "staging", runId1, ".promoted.json"));
    } catch {
      promotedExistsBeforeRecovery = false;
    }
    assert.isFalse(promotedExistsBeforeRecovery);

    // Even BEFORE restart and BEFORE .promoted.json exists, PUT /staging/:runId MUST be rejected with 409.
    const mutateBeforeRestartRes = await fetch(
      `${server1.url}/staging/${runId1}/win-x64/${encodeURIComponent(installerFile1)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${buildJwt1}` },
        body: tamperedPayload,
      },
    );
    assert.equal(mutateBeforeRestartRes.status, 409);

    // Simulate process crash & restart on the exact same dataDir.
    server1Closed = true;
    await server1.close();
    shouldFailFinalize = false;

    const server2 = await relayModule.startRelayServer(baseConfig);
    activeCleanups.push(() => server2.close());

    // Startup reconciled .promoting.json into .promoted.json and promoted-runs/<runId>.json.
    assert.isTrue(
      (await NodeFSP.stat(NodePath.join(dataDir, "staging", runId1, ".promoted.json"))).isFile(),
    );
    assert.isTrue(
      (await NodeFSP.stat(NodePath.join(dataDir, "promoted-runs", `${runId1}.json`))).isFile(),
    );

    // After restart, staging mutation for runId1 is STILL strictly rejected with 409.
    const mutateAfterRestartRes = await fetch(
      `${server2.url}/staging/${runId1}/win-x64/${encodeURIComponent(installerFile1)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${buildJwt1}` },
        body: tamperedPayload,
      },
    );
    assert.equal(mutateAfterRestartRes.status, 409);

    // Retrying PUT /promote/:runId1 with the original payload reconciles deterministically (200).
    const retryPromoteRes = await fetch(`${server2.url}/promote/${runId1}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: version1,
        sourceBranch: "develop",
        sourceRevision: sourceRevision1,
        databaseMigration: databaseMigration1,
      }),
    });
    assert.equal(retryPromoteRes.status, 200);
    assert.deepStrictEqual(await retryPromoteRes.json(), {
      ok: true,
      version: version1,
      artifactCount: 6,
      manifestUrl: "https://updates-internal.example.com/internal.json",
    });

    // Any further duplicate PUT /promote/:runId1 after reconciliation is rejected with 409.
    const secondRetryRes = await fetch(`${server2.url}/promote/${runId1}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt1}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: version1,
        sourceBranch: "develop",
        sourceRevision: sourceRevision1,
        databaseMigration: databaseMigration1,
      }),
    });
    assert.equal(secondRetryRes.status, 409);

    // Verify in-process recovery (without restart): mismatched retry returns 409 and keeps
    // the original manifest intact, while a matching retry reconciles to 200.
    let failOnceForRun2 = true;
    const server3 = await relayModule.startRelayServer(baseConfig, {
      hooks: {
        onBeforeFinalizePromotedSeal: ({ runId }) => {
          if (runId === "89" && failOnceForRun2) {
            failOnceForRun2 = false;
            throw new Error("injected finalize failure for runId 89");
          }
        },
      },
    });
    activeCleanups.push(() => server3.close());

    const runId2 = "89";
    const version2 = "0.1.13-internal.20261208.89";
    const sourceRevision2 = "9".repeat(40);
    const installerFile2 = `CoByte-${version2}-x64.exe`;
    const payload2 = Buffer.from("MZ-original-in-process-recovery-v2", "utf8");
    const buildJwt2 = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runId2,
      sha: sourceRevision2,
    });
    const publishJwt2 = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId2,
      sha: sourceRevision2,
    });
    await stageFiles(
      server3.url,
      runId2,
      buildJwt2,
      version2,
      sourceRevision2,
      96,
      installerFile2,
      payload2,
    );

    const failedPromote2 = await fetch(`${server3.url}/promote/${runId2}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt2}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: version2,
        sourceBranch: "develop",
        sourceRevision: sourceRevision2,
        databaseMigration: 96,
      }),
    });
    assert.equal(failedPromote2.status, 500);

    const mismatchRetry2 = await fetch(`${server3.url}/promote/${runId2}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt2}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "0.1.14-internal.20261208.89",
        sourceBranch: "develop",
        sourceRevision: sourceRevision2,
        databaseMigration: 96,
      }),
    });
    assert.equal(mismatchRetry2.status, 409);

    const currentManifestFinal = JSON.parse(
      await NodeFSP.readFile(NodePath.join(dataDir, "current", "internal.json"), "utf8"),
    ) as {
      version: string;
      artifacts: Array<{ platform: string; arch: string; sha256: string }>;
    };
    assert.equal(currentManifestFinal.version, version2);
    assert.equal(
      currentManifestFinal.artifacts.find(
        (entry) => entry.platform === "win32" && entry.arch === "x64",
      )?.sha256,
      NodeCrypto.createHash("sha256").update(payload2).digest("hex"),
    );
  });

  it("never regresses current/internal.json when a newer release supersedes an incomplete run (R7-1)", async () => {
    const oidc = await startMockOidcServer();

    const enrollmentToken = "enroll-r7-1-secret";
    const adminToken = "admin-r7-1-secret";
    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      startRelayServer: (
        config: Record<string, unknown>,
        options?: {
          hooks?: {
            onAfterWritePromotingSeal?: (ctx: {
              runId: string;
              version: string;
              sealSeq: number;
              recovery: boolean;
            }) => Promise<void> | void;
            onBeforeWriteCurrentManifest?: (ctx: {
              runId: string;
              version: string;
              sealSeq: number;
              recovery: boolean;
            }) => Promise<void> | void;
            onBeforeFinalizePromotedSeal?: (ctx: {
              runId: string;
              version: string;
              recovery: boolean;
            }) => Promise<void> | void;
          };
        },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    const runScenario = async (
      faultPhase: "before-release-swap" | "before-manifest-write" | "before-finalize",
      recoveryMode: "retry" | "restart",
    ) => {
      const dataDir = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), `cobyte-relay-r7-1-${faultPhase}-${recoveryMode}-`),
      );
      activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));

      const baseConfig = {
        host: "127.0.0.1",
        port: 0,
        dataDir,
        publicBaseUrl: "https://updates-internal.example.com",
        enrollmentTokenSha256s: [sha256(enrollmentToken)],
        adminTokenSha256: sha256(adminToken),
        oidcJwksUrl: oidc.jwksUrl,
        oidcIssuer: oidc.issuer,
        oidcAudience: oidc.audience,
        githubRepository: "kaku1210/CoByte",
        githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
        buildEnvironment: "desktop-internal-build",
        publishEnvironment: "desktop-internal-publish",
      };

      const runA = "101";
      const versionA = "1.2.0-internal.1";
      const revA = "a".repeat(40);
      const fileA = `CoByte-${versionA}-x64.exe`;
      const payloadA = Buffer.from(`MZ-run-A-${faultPhase}-${recoveryMode}`, "utf8");

      const runB = "102";
      const versionB = "1.2.1-internal.1";
      const revB = "b".repeat(40);
      const fileB = `CoByte-${versionB}-x64.exe`;
      const payloadB = Buffer.from(`MZ-run-B-${faultPhase}-${recoveryMode}`, "utf8");

      const buildJwtA = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: runA,
        sha: revA,
      });
      const publishJwtA = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: runA,
        sha: revA,
      });
      const buildJwtB = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: runB,
        sha: revB,
      });
      const publishJwtB = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: runB,
        sha: revB,
      });

      let faultRunA = true;
      const server1 = await relayModule.startRelayServer(baseConfig, {
        hooks: {
          onAfterWritePromotingSeal: ({ runId }) => {
            if (faultPhase === "before-release-swap" && runId === runA && faultRunA) {
              faultRunA = false;
              throw new Error("fault after .promoting.json before release swap");
            }
          },
          onBeforeWriteCurrentManifest: ({ runId }) => {
            if (faultPhase === "before-manifest-write" && runId === runA && faultRunA) {
              faultRunA = false;
              throw new Error("fault before current/internal.json write");
            }
          },
          onBeforeFinalizePromotedSeal: ({ runId }) => {
            if (faultPhase === "before-finalize" && runId === runA && faultRunA) {
              faultRunA = false;
              throw new Error("fault after current/internal.json before .promoted.json");
            }
          },
        },
      });
      let server1Closed = false;
      activeCleanups.push(async () => {
        if (!server1Closed) {
          server1Closed = true;
          await server1.close();
        }
      });

      const registerRes = await fetch(`${server1.url}/v1/devices/register`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${enrollmentToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceId: `dev-r7-1-${faultPhase}-${recoveryMode}`,
          deviceName: "R7-1 Test Device",
          platform: "win32",
          arch: "x64",
          appVersion: "1.0.0",
        }),
      });
      assert.equal(registerRes.status, 200);
      const { deviceToken } = (await registerRes.json()) as { deviceToken: string };

      const stage = async (
        baseUrl: string,
        runId: string,
        jwt: string,
        version: string,
        sourceRevision: string,
        fileName: string,
        payload: Buffer<ArrayBuffer>,
      ) => {
        await stageRequiredMatrix({
          baseUrl,
          runId,
          buildJwt: jwt,
          version,
          sourceRevision,
          databaseMigration: 95,
          buildTimestamp: "2026-12-08T10:00:00.000Z",
          targetOverrides: {
            "win-x64": { fileName, payload },
          },
        });
      };

      // Stage and fault Run A
      await stage(server1.url, runA, buildJwtA, versionA, revA, fileA, payloadA);
      const faultedA = await fetch(`${server1.url}/promote/${runA}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: versionA,
          sourceBranch: "develop",
          sourceRevision: revA,
          databaseMigration: 95,
        }),
      });
      assert.equal(faultedA.status, 500);
      assert.isTrue(
        (await NodeFSP.stat(NodePath.join(dataDir, "staging", runA, ".promoting.json"))).isFile(),
      );

      // Promote Run B to completion
      await stage(server1.url, runB, buildJwtB, versionB, revB, fileB, payloadB);
      const promoteB = await fetch(`${server1.url}/promote/${runB}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtB}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: versionB,
          sourceBranch: "develop",
          sourceRevision: revB,
          databaseMigration: 95,
        }),
      });
      assert.equal(promoteB.status, 200);

      let activeUrl = server1.url;
      if (recoveryMode === "restart") {
        server1Closed = true;
        await server1.close();
        const server2 = await relayModule.startRelayServer(baseConfig);
        activeCleanups.push(() => server2.close());
        activeUrl = server2.url;

        // After startup reconciliation, current/internal.json MUST remain on Run B.
        const manifestAfterRestart = await fetch(`${activeUrl}/internal.json`, {
          headers: { authorization: `Bearer ${deviceToken}` },
        });
        assert.equal(manifestAfterRestart.status, 200);
        const manifestJson = (await manifestAfterRestart.json()) as { version: string };
        assert.equal(manifestJson.version, versionB);
      }

      // Matching retry of Run A returns 200 without regressing current/internal.json from Run B.
      const retryA = await fetch(`${activeUrl}/promote/${runA}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: versionA,
          sourceBranch: "develop",
          sourceRevision: revA,
          databaseMigration: 95,
        }),
      });
      assert.equal(retryA.status, 200);

      // GET /internal.json MUST still serve Run B.
      const manifestFinal = await fetch(`${activeUrl}/internal.json`, {
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(manifestFinal.status, 200);
      const manifestFinalJson = (await manifestFinal.json()) as {
        version: string;
        artifacts: Array<{ platform: string; arch: string; sha256: string }>;
      };
      assert.equal(manifestFinalJson.version, versionB);
      assert.equal(
        manifestFinalJson.artifacts.find(
          (entry) => entry.platform === "win32" && entry.arch === "x64",
        )?.sha256,
        NodeCrypto.createHash("sha256").update(payloadB).digest("hex"),
      );

      // Run A's promoted record records pointerPublished: false and supersededByRunId: runB.
      const promotedRecordA = JSON.parse(
        await NodeFSP.readFile(NodePath.join(dataDir, "promoted-runs", `${runA}.json`), "utf8"),
      ) as { pointerPublished: boolean; supersededByRunId?: string };
      assert.equal(promotedRecordA.pointerPublished, false);
      assert.equal(promotedRecordA.supersededByRunId, runB);

      // Run A's staging directory remains permanently immutable (409).
      const mutateStagingA = await fetch(
        `${activeUrl}/staging/${runA}/win-x64/${encodeURIComponent(fileA)}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${buildJwtA}` },
          body: Buffer.from("MZ-tampered-run-A", "utf8"),
        },
      );
      assert.equal(mutateStagingA.status, 409);
    };

    await runScenario("before-release-swap", "retry");
    await runScenario("before-release-swap", "restart");
    await runScenario("before-manifest-write", "retry");
    await runScenario("before-manifest-write", "restart");
    await runScenario("before-finalize", "retry");
    await runScenario("before-finalize", "restart");

    // Also verify startup recovery does NOT publish an unverified partial run when releasePublished
    // is false and no newer run has promoted yet, leaving .promoting.json intact for retry.
    const partialDataDir = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r7-1-partial-"),
    );
    activeCleanups.push(() => NodeFSP.rm(partialDataDir, { recursive: true, force: true }));
    const partialConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir: partialDataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [sha256(enrollmentToken)],
      adminTokenSha256: sha256(adminToken),
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    };
    const partialRunId = "103";
    const partialVersion = "1.2.0-internal.2";
    const partialRev = "c".repeat(40);
    const partialFile = `CoByte-${partialVersion}-x64.exe`;
    const partialBuildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: partialRunId,
      sha: partialRev,
    });
    const partialPublishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: partialRunId,
      sha: partialRev,
    });

    const partialServer1 = await relayModule.startRelayServer(partialConfig, {
      hooks: {
        onAfterWritePromotingSeal: () => {
          throw new Error("simulated crash before release swap");
        },
      },
    });
    const devReg = await fetch(`${partialServer1.url}/v1/devices/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollmentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceId: "dev-r7-1-partial",
        deviceName: "Partial Device",
        platform: "win32",
        arch: "x64",
        appVersion: "1.0.0",
      }),
    });
    const { deviceToken: partialDeviceToken } = (await devReg.json()) as { deviceToken: string };
    await stageRequiredMatrix({
      baseUrl: partialServer1.url,
      runId: partialRunId,
      buildJwt: partialBuildJwt,
      version: partialVersion,
      sourceRevision: partialRev,
      databaseMigration: 95,
      buildTimestamp: "2026-12-08T10:00:00.000Z",
      targetOverrides: {
        "win-x64": { fileName: partialFile, payload: Buffer.from("MZ-partial-binary", "utf8") },
      },
    });
    const failPartial = await fetch(`${partialServer1.url}/promote/${partialRunId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${partialPublishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: partialVersion,
        sourceBranch: "develop",
        sourceRevision: partialRev,
        databaseMigration: 95,
      }),
    });
    assert.equal(failPartial.status, 500);
    await partialServer1.close();

    const partialServer2 = await relayModule.startRelayServer(partialConfig);
    activeCleanups.push(() => partialServer2.close());

    // Startup must NOT publish current/internal.json for an unverified partial run.
    const manifestBeforeRetry = await fetch(`${partialServer2.url}/internal.json`, {
      headers: { authorization: `Bearer ${partialDeviceToken}` },
    });
    assert.equal(manifestBeforeRetry.status, 404);
    assert.isTrue(
      (
        await NodeFSP.stat(
          NodePath.join(partialDataDir, "staging", partialRunId, ".promoting.json"),
        )
      ).isFile(),
    );

    // Matching authenticated retry completes promotion cleanly.
    const retryPartial = await fetch(`${partialServer2.url}/promote/${partialRunId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${partialPublishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: partialVersion,
        sourceBranch: "develop",
        sourceRevision: partialRev,
        databaseMigration: 95,
      }),
    });
    assert.equal(retryPartial.status, 200);
    const manifestAfterRetry = await fetch(`${partialServer2.url}/internal.json`, {
      headers: { authorization: `Bearer ${partialDeviceToken}` },
    });
    assert.equal(manifestAfterRetry.status, 200);
    assert.equal(
      ((await manifestAfterRetry.json()) as { version: string }).version,
      partialVersion,
    );
  });

  it("keeps atomic temp files outside staging/<runId> and sweeps tmp on startup while rejecting unexpected staging files (R7-2)", async () => {
    const oidc = await startMockOidcServer();

    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r7-2-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));

    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
    const enrollmentToken = "enroll-r7-2-secret";
    const baseConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [sha256(enrollmentToken)],
      adminTokenSha256: sha256("admin-r7-2-secret"),
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    };

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      startRelayServer: (
        config: Record<string, unknown>,
        options?: {
          hooks?: {
            onBeforeAtomicRename?: (ctx: {
              targetPath: string;
              tempPath: string;
            }) => Promise<void> | void;
          };
        },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    const runId = "201";
    const version = "1.3.0-internal.1";
    const rev = "d".repeat(40);
    const fileName = `CoByte-${version}-x64.exe`;
    const buildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runId,
      sha: rev,
    });
    const publishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId,
      sha: rev,
    });

    let abortedTempPath = "";
    const server1 = await relayModule.startRelayServer(baseConfig, {
      hooks: {
        onBeforeAtomicRename: ({ targetPath, tempPath }) => {
          if (NodePath.basename(targetPath) === ".promoting.json") {
            abortedTempPath = tempPath;
            throw new Error("simulated crash before .promoting.json rename");
          }
        },
      },
    });

    await stageRequiredMatrix({
      baseUrl: server1.url,
      runId,
      buildJwt,
      version,
      sourceRevision: rev,
      databaseMigration: 95,
      buildTimestamp: "2026-12-08T11:00:00.000Z",
      targetOverrides: {
        "win-x64": { fileName, payload: Buffer.from("MZ-r7-2-binary", "utf8") },
      },
    });

    const crashedPromote = await fetch(`${server1.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision: rev,
        databaseMigration: 95,
      }),
    });
    assert.equal(crashedPromote.status, 500);
    assert.isTrue(abortedTempPath.startsWith(NodePath.join(dataDir, "tmp")));
    assert.isTrue((await NodeFSP.stat(abortedTempPath)).isFile());

    // Zero .tmp files inside staging/<runId>/!
    const stagingEntries = await NodeFSP.readdir(NodePath.join(dataDir, "staging", runId));
    assert.isFalse(stagingEntries.some((name) => name.includes(".tmp")));
    assert.isFalse(stagingEntries.includes(".promoting.json"));

    await server1.close();

    // Restart relay on the same dataDir -> tmp is swept and retry succeeds 200!
    const server2 = await relayModule.startRelayServer(baseConfig);
    activeCleanups.push(() => server2.close());

    const tmpEntriesAfterRestart = await NodeFSP.readdir(NodePath.join(dataDir, "tmp"));
    assert.deepStrictEqual(tmpEntriesAfterRestart, []);

    const retryPromote = await fetch(`${server2.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision: rev,
        databaseMigration: 95,
      }),
    });
    assert.equal(retryPromote.status, 200);

    // Unexpected file inside staging/<runId>/ is STILL rejected with 409.
    const rogueRunId = "202";
    const rogueVersion = "1.3.1-internal.1";
    const rogueBuildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: rogueRunId,
      sha: rev,
    });
    const roguePublishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: rogueRunId,
      sha: rev,
    });
    await stageRequiredMatrix({
      baseUrl: server2.url,
      runId: rogueRunId,
      buildJwt: rogueBuildJwt,
      version: rogueVersion,
      sourceRevision: rev,
      databaseMigration: 95,
      buildTimestamp: "2026-12-08T11:00:00.000Z",
      targetOverrides: {
        "win-x64": {
          fileName: `CoByte-${rogueVersion}-x64.exe`,
          payload: Buffer.from("MZ-r7-2-rogue", "utf8"),
        },
      },
    });
    await NodeFSP.writeFile(
      NodePath.join(dataDir, "staging", rogueRunId, "unexpected-extra-file.txt"),
      "rogue",
      "utf8",
    );
    const roguePromote = await fetch(`${server2.url}/promote/${rogueRunId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${roguePublishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: rogueVersion,
        sourceBranch: "develop",
        sourceRevision: rev,
        databaseMigration: 95,
      }),
    });
    assert.equal(roguePromote.status, 409);
  });

  it("enforces OIDC (repository, workflowSha, workflowRef) provenance across normal promote, recovery, and confirmation while keeping sourceRevision independent (R7-3)", async () => {
    const oidc = await startMockOidcServer();

    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r7-3-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));

    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
    const workflowRefA = "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main";
    const workflowRefB = "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/develop";
    const makeConfig = (githubWorkflowRef: string) => ({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [sha256("enroll-r7-3")],
      adminTokenSha256: sha256("admin-r7-3"),
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflowRef,
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    });

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      startRelayServer: (
        config: Record<string, unknown>,
        options?: {
          hooks?: {
            onAfterWritePromotingSeal?: () => void;
            onBeforeFinalizePromotedSeal?: (ctx: {
              runId: string;
              version: string;
              recovery: boolean;
            }) => Promise<void> | void;
          };
        },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    const runId = "301";
    const version = "1.4.0-internal.1";
    const workflowSha = "1".repeat(40);
    const wrongWorkflowSha = "2".repeat(40);
    // Keep sourceRevision distinct from workflowSha to prove independence.
    const sourceRevision = "3".repeat(40);
    const fileName = `CoByte-${version}-x64.exe`;

    const buildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runId,
      sha: workflowSha,
      job_workflow_ref: workflowRefA,
    });
    const publishJwtMatching = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId,
      sha: workflowSha,
      job_workflow_ref: workflowRefA,
    });
    const publishJwtWrongSha = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId,
      sha: wrongWorkflowSha,
      job_workflow_ref: workflowRefA,
    });
    const publishJwtWrongRef = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId,
      sha: workflowSha,
      job_workflow_ref: workflowRefB,
    });

    let failFinalizeOnce = true;
    const server1 = await relayModule.startRelayServer(makeConfig(workflowRefA), {
      hooks: {
        onBeforeFinalizePromotedSeal: () => {
          if (failFinalizeOnce) {
            failFinalizeOnce = false;
            throw new Error("fault before finalize for R7-3");
          }
        },
      },
    });
    let server1Closed = false;
    activeCleanups.push(async () => {
      if (!server1Closed) {
        server1Closed = true;
        await server1.close();
      }
    });

    await stageRequiredMatrix({
      baseUrl: server1.url,
      runId,
      buildJwt,
      version,
      sourceRevision,
      databaseMigration: 95,
      buildTimestamp: "2026-12-08T12:00:00.000Z",
      targetOverrides: {
        "win-x64": { fileName, payload: Buffer.from("MZ-r7-3-binary", "utf8") },
      },
    });

    const promoteBody = JSON.stringify({
      version,
      sourceBranch: "develop",
      sourceRevision,
      databaseMigration: 95,
    });

    // (a) Normal promote rejects mismatched workflowSha without creating .promoting.json or current/internal.json
    const normalWrongSha = await fetch(`${server1.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtWrongSha}`,
        "content-type": "application/json",
      },
      body: promoteBody,
    });
    assert.equal(normalWrongSha.status, 409);

    // Trigger interrupted promote with matching identity (sourceRevision !== workflowSha succeeds up to fault)
    const faultedPromote = await fetch(`${server1.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtMatching}`,
        "content-type": "application/json",
      },
      body: promoteBody,
    });
    assert.equal(faultedPromote.status, 500);
    assert.isTrue(
      (await NodeFSP.stat(NodePath.join(dataDir, "staging", runId, ".promoting.json"))).isFile(),
    );

    // (b) Interrupted promote recovery rejects mismatched workflowSha and leaves .promoting.json intact
    const recoveryWrongSha = await fetch(`${server1.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtWrongSha}`,
        "content-type": "application/json",
      },
      body: promoteBody,
    });
    assert.equal(recoveryWrongSha.status, 409);
    assert.isTrue(
      (await NodeFSP.stat(NodePath.join(dataDir, "staging", runId, ".promoting.json"))).isFile(),
    );

    // Also verify interrupted promote recovery rejects mismatched workflowRef (when config switches ref)
    server1Closed = true;
    await server1.close();

    // A different configured workflow must leave this seal pending on startup.
    const server2 = await relayModule.startRelayServer(makeConfig(workflowRefB));
    let server2Closed = false;
    activeCleanups.push(async () => {
      if (!server2Closed) {
        server2Closed = true;
        await server2.close();
      }
    });

    const confirmWrongRef = await fetch(`${server2.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtWrongRef}`,
        "content-type": "application/json",
      },
      body: promoteBody,
    });
    assert.equal(confirmWrongRef.status, 409);
    assert.isTrue(
      (await NodeFSP.stat(NodePath.join(dataDir, "staging", runId, ".promoting.json"))).isFile(),
    );
    await expect(
      NodeFSP.stat(NodePath.join(dataDir, "promoted-runs", runId + ".json")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    server2Closed = true;
    await server2.close();

    // Start server3 with workflowRefA again
    const server3 = await relayModule.startRelayServer(makeConfig(workflowRefA));
    activeCleanups.push(() => server3.close());

    // Already-promoted confirmation rejects mismatched workflowSha WITHOUT clearing recoveredBeforeAck!
    const confirmWrongSha = await fetch(`${server3.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtWrongSha}`,
        "content-type": "application/json",
      },
      body: promoteBody,
    });
    assert.equal(confirmWrongSha.status, 409);
    const recordAfterWrongSha = JSON.parse(
      await NodeFSP.readFile(NodePath.join(dataDir, "promoted-runs", `${runId}.json`), "utf8"),
    ) as { recoveredBeforeAck: boolean };
    assert.equal(recordAfterWrongSha.recoveredBeforeAck, true);

    const metaPath = NodePath.join(dataDir, "releases", version, ".release-meta.json");
    const originalMeta = await NodeFSP.readFile(metaPath, "utf8");
    await NodeFSP.writeFile(
      metaPath,
      JSON.stringify({ ...JSON.parse(originalMeta), workflowSha: wrongWorkflowSha }),
    );
    const confirmWithWrongMeta = await fetch(`${server3.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtMatching}`,
        "content-type": "application/json",
      },
      body: promoteBody,
    });
    assert.equal(confirmWithWrongMeta.status, 409);
    assert.equal(
      JSON.parse(
        await NodeFSP.readFile(NodePath.join(dataDir, "promoted-runs", runId + ".json"), "utf8"),
      ).recoveredBeforeAck,
      true,
    );
    await NodeFSP.writeFile(metaPath, originalMeta);

    // Matching workflow identity succeeds on confirmation even though sourceRevision !== workflowSha!
    const confirmMatching = await fetch(`${server3.url}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtMatching}`,
        "content-type": "application/json",
      },
      body: promoteBody,
    });
    assert.equal(confirmMatching.status, 200);
    const recordAfterMatch = JSON.parse(
      await NodeFSP.readFile(NodePath.join(dataDir, "promoted-runs", `${runId}.json`), "utf8"),
    ) as { recoveredBeforeAck: boolean };
    assert.equal(recordAfterMatch.recoveredBeforeAck, false);

    // Also verify interrupted promote recovery rejects mismatched workflowRef directly while .promoting.json is still present
    const runIdRef = "302";
    const versionRef = "1.4.1-internal.1";
    const buildJwtRef = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runIdRef,
      sha: workflowSha,
      job_workflow_ref: workflowRefA,
    });
    const publishJwtRefMatch = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runIdRef,
      sha: workflowSha,
      job_workflow_ref: workflowRefA,
    });
    const publishJwtRefMismatch = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runIdRef,
      sha: workflowSha,
      job_workflow_ref: workflowRefB,
    });
    await stageRequiredMatrix({
      baseUrl: server3.url,
      runId: runIdRef,
      buildJwt: buildJwtRef,
      version: versionRef,
      sourceRevision,
      databaseMigration: 95,
      buildTimestamp: "2026-12-08T12:00:00.000Z",
      targetOverrides: {
        "win-x64": {
          fileName: `CoByte-${versionRef}-x64.exe`,
          payload: Buffer.from("MZ-r7-3-ref", "utf8"),
        },
      },
    });

    // Write a server4 that faults right after .promoting.json (before release swap) so startup keeps .promoting.json
    const server4 = await relayModule.startRelayServer(makeConfig(workflowRefA), {
      hooks: {
        onAfterWritePromotingSeal: () => {
          throw new Error("fault after promoting seal for ref check");
        },
      },
    });
    const faultRef = await fetch(`${server4.url}/promote/${runIdRef}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtRefMatch}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: versionRef,
        sourceBranch: "develop",
        sourceRevision,
        databaseMigration: 95,
      }),
    });
    assert.equal(faultRef.status, 500);
    await server4.close();

    // Restart with workflowRefB so JWT passes OIDC auth, then recovery provenance check rejects mismatched workflowRef!
    const server5 = await relayModule.startRelayServer(makeConfig(workflowRefB));
    activeCleanups.push(() => server5.close());
    const recoveryWrongRef = await fetch(`${server5.url}/promote/${runIdRef}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtRefMismatch}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: versionRef,
        sourceBranch: "develop",
        sourceRevision,
        databaseMigration: 95,
      }),
    });
    assert.equal(recoveryWrongRef.status, 409);
    assert.isTrue(
      (await NodeFSP.stat(NodePath.join(dataDir, "staging", runIdRef, ".promoting.json"))).isFile(),
    );
  });

  it("persists runId -> sealSeq atomically so an interrupted pre-seal run cannot bypass activeSealSeq on retry (R8-1)", async () => {
    const oidc = await startMockOidcServer();
    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r8-1-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));

    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
    const enrollmentToken = "enroll-r8-1-secret";
    const baseConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [sha256(enrollmentToken)],
      adminTokenSha256: sha256("admin-r8-1-secret"),
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    };

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      startRelayServer: (
        config: Record<string, unknown>,
        options?: {
          hooks?: {
            onBeforeAtomicRename?: (ctx: {
              targetPath: string;
              tempPath: string;
            }) => Promise<void> | void;
          };
        },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    const runA = "401";
    const versionA = "0.2.0-internal.1";
    const revA = "a".repeat(40);
    const runB = "402";
    const versionB = "0.2.1-internal.1";
    const revB = "b".repeat(40);

    let faultRunAPromotingRename = true;
    const server1 = await relayModule.startRelayServer(baseConfig, {
      hooks: {
        onBeforeAtomicRename: ({ targetPath }) => {
          if (
            faultRunAPromotingRename &&
            NodePath.basename(targetPath) === ".promoting.json" &&
            targetPath.includes(NodePath.join("staging", runA))
          ) {
            faultRunAPromotingRename = false;
            throw new Error(
              "simulated crash after allocateSealSeq and before .promoting.json rename",
            );
          }
        },
      },
    });
    let server1Closed = false;
    activeCleanups.push(async () => {
      if (!server1Closed) {
        server1Closed = true;
        await server1.close();
      }
    });

    const registerRes = await fetch(`${server1.url}/v1/devices/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollmentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceId: "dev-r8-1",
        deviceName: "R8-1 Device",
        platform: "win32",
        arch: "x64",
        appVersion: "0.1.9",
      }),
    });
    assert.equal(registerRes.status, 200);
    const { deviceToken } = (await registerRes.json()) as { deviceToken: string };

    const buildJwtA = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runA,
      sha: revA,
    });
    const publishJwtA = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runA,
      sha: revA,
    });
    const buildJwtB = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runB,
      sha: revB,
    });
    const publishJwtB = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runB,
      sha: revB,
    });

    await stageRequiredMatrix({
      baseUrl: server1.url,
      runId: runA,
      buildJwt: buildJwtA,
      version: versionA,
      sourceRevision: revA,
      databaseMigration: 95,
    });
    const crashedPromoteA = await fetch(`${server1.url}/promote/${runA}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: versionA,
        sourceBranch: "develop",
        sourceRevision: revA,
        databaseMigration: 95,
      }),
    });
    assert.equal(crashedPromoteA.status, 500);

    // .promoting.json was NOT renamed into place, while .pointer-state.json durably bound runA -> 1.
    const stagingEntriesA = await NodeFSP.readdir(NodePath.join(dataDir, "staging", runA));
    assert.isFalse(stagingEntriesA.includes(".promoting.json"));
    const pointerAfterCrashA = JSON.parse(
      await NodeFSP.readFile(NodePath.join(dataDir, "current", ".pointer-state.json"), "utf8"),
    ) as { nextSealSeq: number; allocatedRuns: Record<string, number> };
    assert.equal(pointerAfterCrashA.allocatedRuns[runA], 1);
    assert.equal(pointerAfterCrashA.nextSealSeq, 2);

    // Promote newer Run B (0.2.1-internal.1) to completion.
    await stageRequiredMatrix({
      baseUrl: server1.url,
      runId: runB,
      buildJwt: buildJwtB,
      version: versionB,
      sourceRevision: revB,
      databaseMigration: 95,
    });
    const promoteB = await fetch(`${server1.url}/promote/${runB}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: versionB,
        sourceBranch: "develop",
        sourceRevision: revB,
        databaseMigration: 95,
      }),
    });
    assert.equal(promoteB.status, 200);

    // Retry Run A: it MUST reuse original sealSeq=1 and be superseded by Run B (sealSeq=2).
    const retryA = await fetch(`${server1.url}/promote/${runA}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: versionA,
        sourceBranch: "develop",
        sourceRevision: revA,
        databaseMigration: 95,
      }),
    });
    assert.equal(retryA.status, 200);

    const promotedRecordA = JSON.parse(
      await NodeFSP.readFile(NodePath.join(dataDir, "promoted-runs", `${runA}.json`), "utf8"),
    ) as { sealSeq: number; pointerPublished: boolean; supersededByRunId?: string };
    assert.equal(promotedRecordA.sealSeq, 1);
    assert.equal(promotedRecordA.pointerPublished, false);
    assert.equal(promotedRecordA.supersededByRunId, runB);

    const manifestBeforeRestart = await fetch(`${server1.url}/internal.json`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(manifestBeforeRestart.status, 200);
    assert.equal(((await manifestBeforeRestart.json()) as { version: string }).version, versionB);

    const lateStageABeforeRestart = await fetch(`${server1.url}/staging/${runA}/win-x64/late.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${buildJwtA}` },
      body: Buffer.from("late"),
    });
    assert.equal(lateStageABeforeRestart.status, 409);

    // Restart relay on the same dataDir -> GET /internal.json stays on Run B and Run A staging stays 409.
    server1Closed = true;
    await server1.close();
    const server2 = await relayModule.startRelayServer(baseConfig);
    activeCleanups.push(() => server2.close());

    const manifestAfterRestart = await fetch(`${server2.url}/internal.json`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(manifestAfterRestart.status, 200);
    assert.equal(((await manifestAfterRestart.json()) as { version: string }).version, versionB);

    const lateStageAAfterRestart = await fetch(`${server2.url}/staging/${runA}/win-x64/late2.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${buildJwtA}` },
      body: Buffer.from("late2"),
    });
    assert.equal(lateStageAAfterRestart.status, 409);
  });

  it("forbids overwriting an existing releases/<version> published by a different runId while preserving same-run recovery (R8-2)", async () => {
    const oidc = await startMockOidcServer();
    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r8-2-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));

    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
    const enrollmentToken = "enroll-r8-2-secret";
    const baseConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [sha256(enrollmentToken)],
      adminTokenSha256: sha256("admin-r8-2-secret"),
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    };

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      startRelayServer: (
        config: Record<string, unknown>,
        options?: {
          hooks?: {
            onBeforeWriteCurrentManifest?: (ctx: {
              runId: string;
              version: string;
              sealSeq: number;
              recovery: boolean;
            }) => Promise<void> | void;
          };
        },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    let failRunCManifestOnce = true;
    const server1 = await relayModule.startRelayServer(baseConfig, {
      hooks: {
        onBeforeWriteCurrentManifest: ({ runId }) => {
          if (runId === "503" && failRunCManifestOnce) {
            failRunCManifestOnce = false;
            throw new Error(
              "simulated crash after moving releases/<version> for same-run recovery",
            );
          }
        },
      },
    });
    let server1Closed = false;
    activeCleanups.push(async () => {
      if (!server1Closed) {
        server1Closed = true;
        await server1.close();
      }
    });

    const registerRes = await fetch(`${server1.url}/v1/devices/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollmentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceId: "dev-r8-2",
        deviceName: "R8-2 Device",
        platform: "win32",
        arch: "x64",
        appVersion: "0.1.9",
      }),
    });
    assert.equal(registerRes.status, 200);
    const { deviceToken } = (await registerRes.json()) as { deviceToken: string };

    const version = "0.2.0-internal.1";
    const runA = "501";
    const revA = "1".repeat(40);
    const runB = "502";
    const revB = "2".repeat(40);
    const winPayloadA = Buffer.from("MZ-RUN-A-CANONICAL-INSTALLER-BYTES", "utf8");
    const winPayloadB = Buffer.from("MZ-RUN-B-CONFLICTING-DIFFERENT-BYTES", "utf8");

    const buildJwtA = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runA,
      sha: revA,
    });
    const publishJwtA = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runA,
      sha: revA,
    });
    await stageRequiredMatrix({
      baseUrl: server1.url,
      runId: runA,
      buildJwt: buildJwtA,
      version,
      sourceRevision: revA,
      databaseMigration: 95,
      targetOverrides: {
        "win-x64": { payload: winPayloadA },
      },
    });
    const promoteA = await fetch(`${server1.url}/promote/${runA}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtA}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision: revA,
        databaseMigration: 95,
      }),
    });
    assert.equal(promoteA.status, 200);

    const manifestA = (await (
      await fetch(`${server1.url}/internal.json`, {
        headers: { authorization: `Bearer ${deviceToken}` },
      })
    ).json()) as {
      version: string;
      sourceRevision: string;
      artifacts: Array<{ platform: string; arch: string; url: string; sha256: string }>;
    };
    const winArtifactA = manifestA.artifacts.find(
      (entry) => entry.platform === "win32" && entry.arch === "x64",
    );
    assert.isDefined(winArtifactA);
    const expectedShaA = NodeCrypto.createHash("sha256").update(winPayloadA).digest("hex");
    assert.equal(winArtifactA?.sha256, expectedShaA);

    // Stage and attempt to promote Run B (runB !== runA) with the SAME version and different bytes -> 409.
    const buildJwtB = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runB,
      sha: revB,
    });
    const publishJwtB = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runB,
      sha: revB,
    });
    await stageRequiredMatrix({
      baseUrl: server1.url,
      runId: runB,
      buildJwt: buildJwtB,
      version,
      sourceRevision: revB,
      databaseMigration: 95,
      targetOverrides: {
        "win-x64": { payload: winPayloadB },
      },
    });
    const promoteB = await fetch(`${server1.url}/promote/${runB}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision: revB,
        databaseMigration: 95,
      }),
    });
    assert.equal(promoteB.status, 409);
    const conflictBody = (await promoteB.json()) as { error?: string; code: string };
    assert.equal(conflictBody.code, "version_already_published");
    assert.equal(
      JSON.parse(
        await NodeFSP.readFile(NodePath.join(dataDir, "staging", runB, ".conflict.json"), "utf8"),
      ).existingRunId,
      runA,
    );
    assert.include(conflictBody.error ?? "", "already been published by another run");
    const auditAfterConflict = await NodeFSP.readFile(
      NodePath.join(dataDir, "audit.ndjson"),
      "utf8",
    );
    assert.include(auditAfterConflict, '"reason":"version_already_published"');

    // Verify GET /internal.json, download URL, and downloaded bytes/SHA-256 remain Run A's before & after restart.
    const verifyRunAIntact = async (baseUrl: string) => {
      const manifestRes = await fetch(`${baseUrl}/internal.json`, {
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifest = (await manifestRes.json()) as typeof manifestA;
      assert.equal(manifest.version, version);
      assert.equal(manifest.sourceRevision, revA);
      const artifact = manifest.artifacts.find(
        (entry) => entry.platform === "win32" && entry.arch === "x64",
      );
      assert.equal(artifact?.url, winArtifactA?.url);
      assert.equal(artifact?.sha256, expectedShaA);

      const downloadPath = new URL(artifact!.url).pathname;
      const dlRes = await fetch(`${baseUrl}${downloadPath}`, {
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(dlRes.status, 200);
      const bytes = Buffer.from(await dlRes.arrayBuffer());
      assert.deepStrictEqual(bytes, winPayloadA);
      assert.equal(NodeCrypto.createHash("sha256").update(bytes).digest("hex"), expectedShaA);
    };

    await verifyRunAIntact(server1.url);

    // Same-run recovery (existingRunId === runId) still works when interrupted after release dir swap.
    const runC = "503";
    const versionC = "0.2.2-internal.1";
    const revC = "3".repeat(40);
    const buildJwtC = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runC,
      sha: revC,
    });
    const publishJwtC = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runC,
      sha: revC,
    });
    await stageRequiredMatrix({
      baseUrl: server1.url,
      runId: runC,
      buildJwt: buildJwtC,
      version: versionC,
      sourceRevision: revC,
      databaseMigration: 95,
    });
    const faultedC = await fetch(`${server1.url}/promote/${runC}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtC}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: versionC,
        sourceBranch: "develop",
        sourceRevision: revC,
        databaseMigration: 95,
      }),
    });
    assert.equal(faultedC.status, 500);
    // Still pointing to Run A before Run C recovers.
    await verifyRunAIntact(server1.url);

    // Restarting relay: Run C recovers cleanly (releases/<versionC> was written by runC).
    // First test restarting while Run A is active by checking Run A before Run C existed? We already
    // verified Run A above; let's verify Run C's same-run retry succeeds on server1, and also test
    // Run A intact across restart with a dedicated Run B check!
    const retryC = await fetch(`${server1.url}/promote/${runC}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtC}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: versionC,
        sourceBranch: "develop",
        sourceRevision: revC,
        databaseMigration: 95,
      }),
    });
    assert.equal(retryC.status, 200);

    server1Closed = true;
    await server1.close();
    const server2 = await relayModule.startRelayServer(baseConfig);
    activeCleanups.push(() => server2.close());

    // After restart, Run A's version is STILL immutable (rejecting Run B with 409) and Run A's download bytes stay intact!
    const retryRunBAfterRestart = await fetch(`${server2.url}/promote/${runB}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwtB}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision: revB,
        databaseMigration: 95,
      }),
    });
    assert.equal(retryRunBAfterRestart.status, 409);
    assert.equal((await retryRunBAfterRestart.json()).code, "version_already_published");

    const downloadPathA = new URL(winArtifactA!.url).pathname;
    const dlAfterRestart = await fetch(`${server2.url}${downloadPathA}`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(dlAfterRestart.status, 200);
    const bytesAfterRestart = Buffer.from(await dlAfterRestart.arrayBuffer());
    assert.deepStrictEqual(bytesAfterRestart, winPayloadA);
    assert.equal(
      NodeCrypto.createHash("sha256").update(bytesAfterRestart).digest("hex"),
      expectedShaA,
    );
  });

  it("sweeps interrupted staging upload .tmp files on startup while keeping sealed staging at 409 (R8-3)", async () => {
    const oidc = await startMockOidcServer();
    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r8-3-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));

    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
    const baseConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [sha256("enroll-r8-3")],
      adminTokenSha256: sha256("admin-r8-3"),
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    };

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      startRelayServer: (
        config: Record<string, unknown>,
        options?: {
          hooks?: {
            onBeforeStagingRename?: (ctx: {
              runId: string;
              target: string;
              fileName: string;
              tempPath: string;
              destPath: string;
            }) => Promise<void> | void;
          };
        },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    let abortedUploadTempPath = "";
    const server1 = await relayModule.startRelayServer(baseConfig, {
      hooks: {
        onBeforeStagingRename: ({ runId, fileName, tempPath }) => {
          if (runId === "601" && fileName === "interrupted.exe") {
            abortedUploadTempPath = tempPath;
            throw new Error("simulated crash before staging upload rename");
          }
        },
      },
    });
    let server1Closed = false;
    activeCleanups.push(async () => {
      if (!server1Closed) {
        server1Closed = true;
        await server1.close();
      }
    });

    const rev = "6".repeat(40);
    // 1. Promote sealedRunId ("602") so we can verify sealed staging remains 409 after restart.
    const sealedRunId = "602";
    const sealedBuildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: sealedRunId,
      sha: rev,
    });
    const sealedPublishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: sealedRunId,
      sha: rev,
    });
    await stageRequiredMatrix({
      baseUrl: server1.url,
      runId: sealedRunId,
      buildJwt: sealedBuildJwt,
      version: "0.2.5-internal.1",
      sourceRevision: rev,
      databaseMigration: 95,
    });
    const promoteSealed = await fetch(`${server1.url}/promote/${sealedRunId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${sealedPublishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "0.2.5-internal.1",
        sourceBranch: "develop",
        sourceRevision: rev,
        databaseMigration: 95,
      }),
    });
    assert.equal(promoteSealed.status, 200);

    // 2. Simulate an interrupted staging upload after writing temp file and before rename.
    const interruptedRunId = "601";
    const interruptedBuildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: interruptedRunId,
      sha: rev,
    });
    const interruptedUpload = await fetch(
      `${server1.url}/staging/${interruptedRunId}/win-x64/interrupted.exe`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${interruptedBuildJwt}` },
        body: Buffer.from("MZ-INTERRUPTED-UPLOAD-TEMP-BYTES", "utf8"),
      },
    );
    assert.equal(interruptedUpload.status, 500);
    assert.isTrue(abortedUploadTempPath.startsWith(NodePath.join(dataDir, "tmp")));
    assert.isTrue((await NodeFSP.stat(abortedUploadTempPath)).isFile());

    // Restart relay -> startup sweepTmpDir() cleans up the upload temp file, while sealed run stays 409.
    server1Closed = true;
    await server1.close();
    const server2 = await relayModule.startRelayServer(baseConfig);
    activeCleanups.push(() => server2.close());

    const tmpEntries = await NodeFSP.readdir(NodePath.join(dataDir, "tmp"));
    assert.deepStrictEqual(tmpEntries, []);

    const sealedStageAttempt = await fetch(
      `${server2.url}/staging/${sealedRunId}/win-x64/tamper.exe`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${sealedBuildJwt}` },
        body: Buffer.from("tamper"),
      },
    );
    assert.equal(sealedStageAttempt.status, 409);
  });

  it("rejects promotion when only win32/arm64 is missing and serves win32/arm64 once staged (R8-5)", async () => {
    const oidc = await startMockOidcServer();
    const enrollmentToken = "enroll-r8-5-secret";
    const relay = await startRelayProcess({
      jwksUrl: oidc.jwksUrl,
      issuer: oidc.issuer,
      audience: oidc.audience,
      enrollmentToken,
      adminToken: "admin-r8-5-secret",
    });

    const runId = "701";
    const version = "0.2.6-internal.1";
    const rev = "7".repeat(40);
    const winArm64Payload = Buffer.from("MZ-COBYTE-WIN-ARM64-EXACT-INSTALLER", "utf8");
    const buildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: runId,
      sha: rev,
    });
    const publishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: runId,
      sha: rev,
    });

    // Stage all required targets EXCEPT win-arm64.
    await stageRequiredMatrix({
      baseUrl: relay.baseUrl,
      runId,
      buildJwt,
      version,
      sourceRevision: rev,
      databaseMigration: 95,
      omitTargets: ["win-arm64"],
    });

    const missingArm64Promote = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision: rev,
        databaseMigration: 95,
      }),
    });
    assert.equal(missingArm64Promote.status, 409);
    const missingBody = (await missingArm64Promote.json()) as {
      error?: string;
    };
    assert.include(missingBody.error ?? "", "win32/arm64");
    const auditAfterMissing = await NodeFSP.readFile(
      NodePath.join(relay.dataDir, "audit.ndjson"),
      "utf8",
    );
    assert.include(auditAfterMissing, '"reason":"missing_required_targets"');

    // Stage win-arm64 and retry promote -> succeeds with all 6 targets including win32/arm64.
    for (const item of [
      { name: `CoByte-${version}-arm64.exe`, body: winArm64Payload },
      {
        name: "desktop-build-info.json",
        body: JSON.stringify({
          artifactVersion: version,
          channel: "internal",
          sourceBranch: "develop",
          sourceRevision: rev,
          buildTimestamp: "2026-12-08T06:00:00.000Z",
          platform: "win32",
          arch: "arm64",
          databaseMigration: 95,
        }),
      },
    ]) {
      const res = await fetch(
        `${relay.baseUrl}/staging/${runId}/win-arm64/${encodeURIComponent(item.name)}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${buildJwt}` },
          body: item.body,
        },
      );
      assert.equal(res.status, 201);
    }

    const completePromote = await fetch(`${relay.baseUrl}/promote/${runId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${publishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version,
        sourceBranch: "develop",
        sourceRevision: rev,
        databaseMigration: 95,
      }),
    });
    assert.equal(completePromote.status, 200);
    const completeBody = (await completePromote.json()) as { artifactCount: number };
    assert.equal(completeBody.artifactCount, 6);

    const regRes = await fetch(`${relay.baseUrl}/v1/devices/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollmentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceId: "dev-win-arm64",
        deviceName: "Windows ARM64 Device",
        platform: "win32",
        arch: "arm64",
        appVersion: "0.1.9",
      }),
    });
    assert.equal(regRes.status, 200);
    const { deviceToken } = (await regRes.json()) as { deviceToken: string };

    const manifestRes = await fetch(`${relay.baseUrl}/internal.json`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(manifestRes.status, 200);
    const manifest = (await manifestRes.json()) as {
      artifacts: Array<{ platform: string; arch: string; url: string; sha256: string }>;
    };
    const arm64Artifact = manifest.artifacts.find(
      (entry) => entry.platform === "win32" && entry.arch === "arm64",
    );
    assert.isDefined(arm64Artifact);
    const expectedSha = NodeCrypto.createHash("sha256").update(winArm64Payload).digest("hex");
    assert.equal(arm64Artifact?.sha256, expectedSha);

    const dlRes = await fetch(`${relay.baseUrl}${new URL(arm64Artifact!.url).pathname}`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(dlRes.status, 200);
    assert.deepStrictEqual(Buffer.from(await dlRes.arrayBuffer()), winArm64Payload);
  });

  it("unifies version-ownership conflict checks across sealed pending promotions, startup recovery, request recovery, and confirmation (R9-1)", async () => {
    const oidc = await startMockOidcServer();
    const enrollmentToken = "enroll-r9-1-secret";
    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      startRelayServer: (
        config: Record<string, unknown>,
        options?: {
          hooks?: {
            onAfterWritePromotingSeal?: (ctx: {
              runId: string;
              version: string;
              sealSeq: number;
              recovery: boolean;
            }) => Promise<void> | void;
            onBeforeWriteCurrentManifest?: (ctx: {
              runId: string;
              version: string;
              sealSeq: number;
              recovery: boolean;
            }) => Promise<void> | void;
          };
        },
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    const makeBaseConfig = (dataDir: string) => ({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [sha256(enrollmentToken)],
      adminTokenSha256: sha256("admin-r9-1"),
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    });

    // Lower sealSeq Run A faults after sealing, higher sealSeq Run B publishes the same version;
    // Run A request recovery must return 409 conflict instead of superseded 200.
    {
      const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r9-1a-"));
      activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));
      const baseConfig = makeBaseConfig(dataDir);

      let faultRunA = true;
      const server1 = await relayModule.startRelayServer(baseConfig, {
        hooks: {
          onAfterWritePromotingSeal: ({ runId }) => {
            if (runId === "31001" && faultRunA) {
              faultRunA = false;
              throw new Error("simulated crash right after sealing runA .promoting.json");
            }
          },
        },
      });
      let server1Closed = false;
      activeCleanups.push(async () => {
        if (!server1Closed) {
          server1Closed = true;
          await server1.close();
        }
      });

      const regRes = await fetch(`${server1.url}/v1/devices/register`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${enrollmentToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceId: "dev-r9-1a",
          deviceName: "R9-1A Device",
          platform: "win32",
          arch: "x64",
          appVersion: "0.1.9",
        }),
      });
      assert.equal(regRes.status, 200);
      const { deviceToken } = (await regRes.json()) as { deviceToken: string };

      const version = "0.2.0-internal.1";
      const runA = "31001";
      const runB = "31002";
      const revA = "a".repeat(40);
      const revB = "b".repeat(40);
      const payloadA = Buffer.from("MZ-RUN-31001-STALE-INSTALLER", "utf8");
      const payloadB = Buffer.from("MZ-RUN-31002-CANONICAL-INSTALLER", "utf8");

      const buildJwtA = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: runA,
        sha: revA,
      });
      const publishJwtA = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: runA,
        sha: revA,
      });
      const buildJwtB = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: runB,
        sha: revB,
      });
      const publishJwtB = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: runB,
        sha: revB,
      });

      await stageRequiredMatrix({
        baseUrl: server1.url,
        runId: runA,
        buildJwt: buildJwtA,
        version,
        sourceRevision: revA,
        databaseMigration: 95,
        targetOverrides: { "win-x64": { payload: payloadA } },
      });
      // Run A seals .promoting.json (sealSeq=1) and crashes before publishing releases/0.2.0-internal.1/.
      const faultedPromoteA = await fetch(`${server1.url}/promote/${runA}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: revA,
          databaseMigration: 95,
        }),
      });
      assert.equal(faultedPromoteA.status, 500);
      assert.isTrue(
        (await NodeFSP.stat(NodePath.join(dataDir, "staging", runA, ".promoting.json"))).isFile(),
      );

      // Run B stages and finishes publishing 0.2.0-internal.1 (sealSeq=2).
      await stageRequiredMatrix({
        baseUrl: server1.url,
        runId: runB,
        buildJwt: buildJwtB,
        version,
        sourceRevision: revB,
        databaseMigration: 95,
        targetOverrides: { "win-x64": { payload: payloadB } },
      });
      const promoteB = await fetch(`${server1.url}/promote/${runB}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtB}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: revB,
          databaseMigration: 95,
        }),
      });
      assert.equal(promoteB.status, 200);

      // Before restart: Run A retries promote. Must NOT return superseded 200; must return 409!
      const retryA = await fetch(`${server1.url}/promote/${runA}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: revA,
          databaseMigration: 95,
        }),
      });
      assert.equal(retryA.status, 409);
      assert.include(
        ((await retryA.json()) as { error?: string }).error ?? "",
        "already been published",
      );

      // Staging dir for Run A must remain sealed (.conflict.json) and no promoted-runs/31001.json written.
      assert.isTrue(
        (await NodeFSP.stat(NodePath.join(dataDir, "staging", runA, ".conflict.json"))).isFile(),
      );
      let promotedLedgerExists = true;
      try {
        await NodeFSP.stat(NodePath.join(dataDir, "promoted-runs", `${runA}.json`));
      } catch {
        promotedLedgerExists = false;
      }
      assert.isFalse(promotedLedgerExists);

      const stageIntoConflictedA = await fetch(
        `${server1.url}/staging/${runA}/win-x64/tamper.exe`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${buildJwtA}` },
          body: Buffer.from("tamper"),
        },
      );
      assert.equal(stageIntoConflictedA.status, 409);

      // Restart and verify Run A stays 409 on both promote & stage, while Run B's release/pointer/bytes remain intact.
      server1Closed = true;
      await server1.close();
      const server2 = await relayModule.startRelayServer(baseConfig);
      let server2Closed = false;
      activeCleanups.push(async () => {
        if (!server2Closed) {
          server2Closed = true;
          await server2.close();
        }
      });

      const retryAAfterRestart = await fetch(`${server2.url}/promote/${runA}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: revA,
          databaseMigration: 95,
        }),
      });
      assert.equal(retryAAfterRestart.status, 409);

      const releaseMeta = JSON.parse(
        await NodeFSP.readFile(
          NodePath.join(dataDir, "releases", version, ".release-meta.json"),
          "utf8",
        ),
      ) as { runId: string };
      assert.equal(releaseMeta.runId, runB);
      const pointerState = JSON.parse(
        await NodeFSP.readFile(NodePath.join(dataDir, "current", ".pointer-state.json"), "utf8"),
      ) as { activeRunId: string; activeVersion: string };
      assert.equal(pointerState.activeRunId, runB);
      assert.equal(pointerState.activeVersion, version);

      const manifest = (await (
        await fetch(`${server2.url}/internal.json`, {
          headers: { authorization: `Bearer ${deviceToken}` },
        })
      ).json()) as {
        version: string;
        sourceRevision: string;
        artifacts: Array<{ platform: string; arch: string; url: string; sha256: string }>;
      };
      assert.equal(manifest.version, version);
      assert.equal(manifest.sourceRevision, revB);
      const winArtifact = manifest.artifacts.find(
        (entry) => entry.platform === "win32" && entry.arch === "x64",
      );
      assert.equal(winArtifact?.sha256, sha256(payloadB.toString("utf8")));
      const dlBytes = Buffer.from(
        await (
          await fetch(`${server2.url}${new URL(winArtifact!.url).pathname}`, {
            headers: { authorization: `Bearer ${deviceToken}` },
          })
        ).arrayBuffer(),
      );
      assert.deepStrictEqual(dlBytes, payloadB);
    }

    // Lower sealSeq Run A faults after sealing and Run B publishes the same version before restart;
    // startup recovery must seal Run A as a conflict instead of finalizing it as superseded.
    {
      const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r9-1a2-"));
      activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));
      const baseConfig = makeBaseConfig(dataDir);

      let faultRunA = true;
      const server1 = await relayModule.startRelayServer(baseConfig, {
        hooks: {
          onAfterWritePromotingSeal: ({ runId }) => {
            if (runId === "31003" && faultRunA) {
              faultRunA = false;
              throw new Error("simulated crash right after sealing runA2 .promoting.json");
            }
          },
        },
      });
      let server1Closed = false;
      activeCleanups.push(async () => {
        if (!server1Closed) {
          server1Closed = true;
          await server1.close();
        }
      });

      const version = "0.2.0-internal.1";
      const runA = "31003";
      const runB = "31004";
      const revA = "1".repeat(40);
      const revB = "2".repeat(40);
      const buildJwtA = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: runA,
        sha: revA,
      });
      const publishJwtA = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: runA,
        sha: revA,
      });
      const buildJwtB = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: runB,
        sha: revB,
      });
      const publishJwtB = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: runB,
        sha: revB,
      });

      const previousRunId = "31000";
      const previousVersion = "0.1.0";
      const previousClaims = { run_id: previousRunId, sha: revA };
      await stageRequiredMatrix({
        baseUrl: server1.url,
        runId: previousRunId,
        version: previousVersion,
        sourceRevision: revA,
        databaseMigration: 95,
        buildJwt: oidc.signJwt({ ...previousClaims, environment: "desktop-internal-build" }),
      });
      const previousJwt = oidc.signJwt({
        ...previousClaims,
        environment: "desktop-internal-publish",
      });
      const previousPromotion = await fetch(`${server1.url}/promote/${previousRunId}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${previousJwt}`, "content-type": "application/json" },
        body: JSON.stringify({
          version: previousVersion,
          sourceBranch: "develop",
          sourceRevision: revA,
          databaseMigration: 95,
        }),
      });
      assert.equal(previousPromotion.status, 200);

      await stageRequiredMatrix({
        baseUrl: server1.url,
        runId: runA,
        buildJwt: buildJwtA,
        version,
        sourceRevision: revA,
        databaseMigration: 95,
      });
      const faultedA = await fetch(`${server1.url}/promote/${runA}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: revA,
          databaseMigration: 95,
        }),
      });
      assert.equal(faultedA.status, 500);

      await stageRequiredMatrix({
        baseUrl: server1.url,
        runId: runB,
        buildJwt: buildJwtB,
        version,
        sourceRevision: revB,
        databaseMigration: 95,
      });
      const promoteB = await fetch(`${server1.url}/promote/${runB}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtB}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: revB,
          databaseMigration: 95,
        }),
      });
      assert.equal(promoteB.status, 200);

      server1Closed = true;
      await server1.close();
      const releaseDir = NodePath.join(dataDir, "releases", version);
      const savedRelease = NodePath.join(dataDir, "saved-release");
      const ownerLedger = NodePath.join(dataDir, "promoted-runs", runB + ".json");
      const savedLedger = NodePath.join(dataDir, "saved-ledger");
      await NodeFSP.rename(releaseDir, savedRelease);
      await NodeFSP.rename(ownerLedger, savedLedger);
      const pendingPath = NodePath.join(dataDir, "staging", runA, ".promoting.json");
      const manifestPath = NodePath.join(dataDir, "current", "internal.json");
      const statePath = NodePath.join(dataDir, "current", ".pointer-state.json");
      const pending = await NodeFSP.readFile(pendingPath, "utf8");
      const manifestBefore = await NodeFSP.readFile(manifestPath, "utf8");
      const stateBefore = await NodeFSP.readFile(statePath, "utf8");
      assert.equal(JSON.parse(stateBefore).activeRunId, runB);
      const assertStillPending = async (expectedState: string) => {
        assert.equal(await NodeFSP.readFile(pendingPath, "utf8"), pending);
        assert.equal(await NodeFSP.readFile(manifestPath, "utf8"), manifestBefore);
        assert.equal(await NodeFSP.readFile(statePath, "utf8"), expectedState);
        await expect(
          NodeFSP.stat(NodePath.join(dataDir, "staging", runA, ".conflict.json")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      };
      const verifyPreservedRecovery = async (expectedState: string, freshRunId?: string) => {
        const restarted = await relayModule.startRelayServer(baseConfig);
        try {
          await assertStillPending(expectedState);
          const retry = await fetch(`${restarted.url}/promote/${runA}`, {
            method: "PUT",
            headers: { authorization: `Bearer ${publishJwtA}`, "content-type": "application/json" },
            body: JSON.stringify({
              version,
              sourceBranch: "develop",
              sourceRevision: revA,
              databaseMigration: 95,
            }),
          });
          assert.equal(retry.status, 409);
          assert.equal((await retry.json()).code, "staging_provenance_mismatch");
          if (freshRunId) {
            const claims = { run_id: freshRunId, sha: revA };
            await stageRequiredMatrix({
              baseUrl: restarted.url,
              runId: freshRunId,
              version,
              sourceRevision: revA,
              databaseMigration: 95,
              buildJwt: oidc.signJwt({ ...claims, environment: "desktop-internal-build" }),
            });
            const jwt = oidc.signJwt({ ...claims, environment: "desktop-internal-publish" });
            const fresh = await fetch(`${restarted.url}/promote/${freshRunId}`, {
              method: "PUT",
              headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
              body: JSON.stringify({
                version,
                sourceBranch: "develop",
                sourceRevision: revA,
                databaseMigration: 95,
              }),
            });
            assert.equal(fresh.status, 409);
            assert.equal((await fresh.json()).code, "staging_provenance_mismatch");
            for (const name of [".promoting.json", ".conflict.json"]) {
              await expect(
                NodeFSP.stat(NodePath.join(dataDir, "staging", freshRunId, name)),
              ).rejects.toMatchObject({ code: "ENOENT" });
            }
          }
          await assertStillPending(expectedState);
        } finally {
          await restarted.close();
        }
      };
      await verifyPreservedRecovery(stateBefore);
      const rawState = JSON.parse(stateBefore);
      const priorState = JSON.stringify({
        ...rawState,
        activeVersion: previousVersion,
        activeRunId: previousRunId,
        activeSealSeq: rawState.allocatedRuns[previousRunId],
      });
      await NodeFSP.writeFile(statePath, priorState);
      await verifyPreservedRecovery(priorState, "31100");
      await expect(NodeFSP.stat(releaseDir)).rejects.toMatchObject({ code: "ENOENT" });
      await NodeFSP.rename(savedRelease, releaseDir);
      await NodeFSP.rename(savedLedger, ownerLedger);
      for (const change of [
        { activeRunId: runA, activeSealSeq: 1 },
        { activeSealSeq: 1, allocatedRuns: { [runB]: 1 } },
        { activeVersion: "0.1.0" },
        { allocatedRuns: { ...rawState.allocatedRuns, [runB]: 1 } },
        { allocatedRuns: { ...rawState.allocatedRuns, "31101": rawState.activeSealSeq } },
        { ...JSON.parse(priorState), allocatedRuns: { [previousRunId]: 1, [runA]: 2 } },
        { allocatedRuns: { ...rawState.allocatedRuns, [runA]: 1 } },
      ]) {
        const contradictoryState = JSON.stringify({ ...rawState, ...change });
        await NodeFSP.writeFile(statePath, contradictoryState);
        await verifyPreservedRecovery(contradictoryState);
      }
      await NodeFSP.writeFile(statePath, stateBefore);

      const ownerSeal = NodePath.join(dataDir, "staging", runB, ".promoted.json");
      for (const [file, invalid] of [
        [ownerSeal, "[]"],
        [ownerLedger, "null"],
        [NodePath.join(dataDir, "staging", runB, ".provenance.json"), "false"],
        [NodePath.join(releaseDir, ".release-meta.json"), "{"],
      ] as const) {
        const original = await NodeFSP.readFile(file, "utf8");
        await NodeFSP.writeFile(file, invalid);
        await verifyPreservedRecovery(stateBefore);
        assert.equal(await NodeFSP.readFile(file, "utf8"), invalid);
        await NodeFSP.writeFile(file, original);
      }

      // With ownership evidence restored, startup can persist the conflict.
      const server2 = await relayModule.startRelayServer(baseConfig);
      let server2Closed = false;
      activeCleanups.push(async () => {
        if (!server2Closed) {
          server2Closed = true;
          await server2.close();
        }
      });

      assert.isTrue(
        (await NodeFSP.stat(NodePath.join(dataDir, "staging", runA, ".conflict.json"))).isFile(),
      );
      let promotedLedgerExists = true;
      try {
        await NodeFSP.stat(NodePath.join(dataDir, "promoted-runs", `${runA}.json`));
      } catch {
        promotedLedgerExists = false;
      }
      assert.isFalse(promotedLedgerExists);

      const promoteAAfterStartup = await fetch(`${server2.url}/promote/${runA}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: revA,
          databaseMigration: 95,
        }),
      });
      assert.equal(promoteAAfterStartup.status, 409);

      const stageAAfterStartup = await fetch(`${server2.url}/staging/${runA}/win-x64/tamper.exe`, {
        method: "PUT",
        headers: { authorization: `Bearer ${buildJwtA}` },
        body: Buffer.from("tamper"),
      });
      assert.equal(stageAAfterStartup.status, 409);
    }

    // Both Run A and higher-sealSeq Run B seal identical manifest bytes; Run A finishes publishing
    // and Run B faults, so startup recovery must not attribute .pointer-state.json to Run B.
    {
      const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r9-1b-"));
      activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));
      const baseConfig = makeBaseConfig(dataDir);

      let resolveRunASealed!: () => void;
      const runASealed = new Promise<void>((resolve) => {
        resolveRunASealed = resolve;
      });
      let releaseRunA!: () => void;
      const waitForRunARelease = new Promise<void>((resolve) => {
        releaseRunA = resolve;
      });
      let faultSameRunOnce = true;

      const server1 = await relayModule.startRelayServer(baseConfig, {
        hooks: {
          onAfterWritePromotingSeal: async ({ runId }) => {
            if (runId === "31001") {
              resolveRunASealed();
              await waitForRunARelease;
            }
            if (runId === "31002") {
              throw new Error("simulated crash after sealing identical-manifest runB");
            }
          },
          onBeforeWriteCurrentManifest: ({ runId }) => {
            if (runId === "31009" && faultSameRunOnce) {
              faultSameRunOnce = false;
              throw new Error("simulated crash after release swap for same-run recovery");
            }
          },
        },
      });
      let server1Closed = false;
      activeCleanups.push(async () => {
        if (!server1Closed) {
          server1Closed = true;
          await server1.close();
        }
      });

      const regRes = await fetch(`${server1.url}/v1/devices/register`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${enrollmentToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceId: "dev-r9-1b",
          deviceName: "R9-1B Device",
          platform: "win32",
          arch: "x64",
          appVersion: "0.1.9",
        }),
      });
      assert.equal(regRes.status, 200);
      const { deviceToken } = (await regRes.json()) as { deviceToken: string };

      const version = "0.2.0-internal.1";
      const runA = "31001";
      const runB = "31002";
      const sharedRev = "c".repeat(40);
      const sharedBuildTimestamp = "2026-12-08T10:00:00.000Z";
      const sharedPayload = Buffer.from("MZ-IDENTICAL-MANIFEST-BYTES", "utf8");

      const buildJwtA = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: runA,
        sha: sharedRev,
      });
      const publishJwtA = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: runA,
        sha: sharedRev,
      });
      const buildJwtB = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: runB,
        sha: sharedRev,
      });
      const publishJwtB = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: runB,
        sha: sharedRev,
      });

      // Stage identical artifacts/timestamps/revision for both Run A and Run B.
      await stageRequiredMatrix({
        baseUrl: server1.url,
        runId: runA,
        buildJwt: buildJwtA,
        version,
        sourceRevision: sharedRev,
        databaseMigration: 95,
        buildTimestamp: sharedBuildTimestamp,
        targetOverrides: { "win-x64": { payload: sharedPayload } },
      });
      await stageRequiredMatrix({
        baseUrl: server1.url,
        runId: runB,
        buildJwt: buildJwtB,
        version,
        sourceRevision: sharedRev,
        databaseMigration: 95,
        buildTimestamp: sharedBuildTimestamp,
        targetOverrides: { "win-x64": { payload: sharedPayload } },
      });

      // Start Run A promote -> pauses right after writing .promoting.json (sealSeq=1).
      const promoteAPromise = fetch(`${server1.url}/promote/${runA}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: sharedRev,
          databaseMigration: 95,
        }),
      });
      await runASealed;

      // While Run A is paused before release swap, Run B seals .promoting.json (sealSeq=2) with IDENTICAL
      // targetManifest bytes and crashes right after sealing.
      const faultedPromoteB = await fetch(`${server1.url}/promote/${runB}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtB}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: sharedRev,
          databaseMigration: 95,
        }),
      });
      assert.equal(faultedPromoteB.status, 500);
      assert.isTrue(
        (await NodeFSP.stat(NodePath.join(dataDir, "staging", runB, ".promoting.json"))).isFile(),
      );

      // Now let Run A complete publishing releases/0.2.0-internal.1/ (sealSeq=1).
      releaseRunA();
      const promoteA = await promoteAPromise;
      assert.equal(promoteA.status, 200);

      // Restart relay WITHOUT retrying Run B first -> startup recovery sees Run B (sealSeq=2 > activeSealSeq=1)
      // with identical manifest bytes! Startup MUST reject Run B as conflict, keep .pointer-state.json on Run A,
      // and seal staging/31002/.conflict.json.
      server1Closed = true;
      await server1.close();
      const server2 = await relayModule.startRelayServer(baseConfig);
      let server2Closed = false;
      activeCleanups.push(async () => {
        if (!server2Closed) {
          server2Closed = true;
          await server2.close();
        }
      });

      const releaseMeta = JSON.parse(
        await NodeFSP.readFile(
          NodePath.join(dataDir, "releases", version, ".release-meta.json"),
          "utf8",
        ),
      ) as { runId: string; sealSeq: number };
      assert.equal(releaseMeta.runId, runA);

      const pointerState = JSON.parse(
        await NodeFSP.readFile(NodePath.join(dataDir, "current", ".pointer-state.json"), "utf8"),
      ) as { activeRunId: string; activeVersion: string; activeSealSeq: number };
      assert.equal(pointerState.activeRunId, runA);
      assert.equal(pointerState.activeVersion, version);
      assert.equal(pointerState.activeSealSeq, releaseMeta.sealSeq);

      assert.isTrue(
        (await NodeFSP.stat(NodePath.join(dataDir, "staging", runB, ".conflict.json"))).isFile(),
      );
      let runBLedgerExists = true;
      try {
        await NodeFSP.stat(NodePath.join(dataDir, "promoted-runs", `${runB}.json`));
      } catch {
        runBLedgerExists = false;
      }
      assert.isFalse(runBLedgerExists);

      // Both promote and stage for Run B must return 409 after restart.
      const retryBAfterRestart = await fetch(`${server2.url}/promote/${runB}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${publishJwtB}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version,
          sourceBranch: "develop",
          sourceRevision: sharedRev,
          databaseMigration: 95,
        }),
      });
      assert.equal(retryBAfterRestart.status, 409);

      const stageBAfterRestart = await fetch(`${server2.url}/staging/${runB}/win-x64/tamper.exe`, {
        method: "PUT",
        headers: { authorization: `Bearer ${buildJwtB}` },
        body: Buffer.from("tamper"),
      });
      assert.equal(stageBAfterRestart.status, 409);

      // Verify GET /internal.json and downloaded bytes/SHA-256 remain Run A's.
      const manifestRes = await fetch(`${server2.url}/internal.json`, {
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifest = (await manifestRes.json()) as {
        version: string;
        artifacts: Array<{ platform: string; arch: string; url: string; sha256: string }>;
      };
      const winArtifact = manifest.artifacts.find(
        (entry) => entry.platform === "win32" && entry.arch === "x64",
      );
      assert.equal(winArtifact?.sha256, sha256(sharedPayload.toString("utf8")));
      const dlBytes = Buffer.from(
        await (
          await fetch(`${server2.url}${new URL(winArtifact!.url).pathname}`, {
            headers: { authorization: `Bearer ${deviceToken}` },
          })
        ).arrayBuffer(),
      );
      assert.deepStrictEqual(dlBytes, sharedPayload);

      // Confirmation path check: if a legacy/corrupted promoted record with recoveredBeforeAck=true
      // claims Run A's published version under another runId, confirmation MUST return 409!
      const spoofRunId = "31008";
      const spoofPublishJwt = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: spoofRunId,
        sha: sharedRev,
      });
      await NodeFSP.mkdir(NodePath.join(dataDir, "staging", spoofRunId), { recursive: true });
      const spoofPromoted = {
        runId: spoofRunId,
        sealSeq: 99,
        version,
        sourceBranch: "develop",
        sourceRevision: sharedRev,
        databaseMigration: 95,
        authMode: "oidc",
        repository: "kaku1210/CoByte",
        workflowSha: sharedRev,
        workflowRef: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main",
        artifactCount: 6,
        recoveredBeforeAck: true,
        pointerPublished: false,
      };
      await NodeFSP.writeFile(
        NodePath.join(dataDir, "staging", spoofRunId, ".promoted.json"),
        JSON.stringify(spoofPromoted, null, 2),
      );
      await NodeFSP.writeFile(
        NodePath.join(dataDir, "staging", spoofRunId, ".provenance.json"),
        JSON.stringify({
          runId: spoofRunId,
          version,
          sourceRevision: sharedRev,
          authMode: spoofPromoted.authMode,
          repository: spoofPromoted.repository,
          workflowSha: sharedRev,
          workflowRef: spoofPromoted.workflowRef,
        }),
      );
      const confirmSpoof = (url: string) =>
        fetch(`${url}/promote/${spoofRunId}`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${spoofPublishJwt}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            version,
            sourceBranch: "develop",
            sourceRevision: sharedRev,
            databaseMigration: 95,
          }),
        });
      const releaseDir = NodePath.join(dataDir, "releases", version);
      const statePath = NodePath.join(dataDir, "current", ".pointer-state.json");
      const manifestPath = NodePath.join(dataDir, "current", "internal.json");
      const manifestBefore = await NodeFSP.readFile(manifestPath, "utf8");
      const savedRelease = NodePath.join(dataDir, "saved-release");
      const savedState = NodePath.join(dataDir, "saved-state");
      await NodeFSP.rename(releaseDir, savedRelease);
      await NodeFSP.rename(statePath, savedState);
      const confirmationPath = NodePath.join(dataDir, "staging", spoofRunId, ".promoted.json");
      const confirmation = await NodeFSP.readFile(confirmationPath, "utf8");
      const confirmationLedger = NodePath.join(dataDir, "promoted-runs", spoofRunId + ".json");
      await NodeFSP.writeFile(confirmationLedger, confirmation);
      const historyOnly = await confirmSpoof(server2.url);
      assert.equal(historyOnly.status, 409);
      assert.equal((await historyOnly.json()).code, "staging_provenance_mismatch");
      assert.equal(await NodeFSP.readFile(confirmationPath, "utf8"), confirmation);
      assert.equal(await NodeFSP.readFile(confirmationLedger, "utf8"), confirmation);
      assert.equal(await NodeFSP.readFile(manifestPath, "utf8"), manifestBefore);
      await expect(NodeFSP.stat(statePath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        NodeFSP.stat(NodePath.join(dataDir, "staging", spoofRunId, ".conflict.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await NodeFSP.rename(savedRelease, releaseDir);
      await NodeFSP.rename(savedState, statePath);
      const consistentState = await NodeFSP.readFile(statePath, "utf8");
      const ownerSealPath = NodePath.join(dataDir, "staging", runA, ".promoted.json");
      for (const [file, invalid] of [
        [statePath, JSON.stringify({ ...JSON.parse(consistentState), activeSealSeq: 0 })],
        [ownerSealPath, "[]"],
        [confirmationLedger, "null"],
      ] as const) {
        const original = await NodeFSP.readFile(file, "utf8");
        await NodeFSP.writeFile(file, invalid);
        const denied = await confirmSpoof(server2.url);
        assert.equal(denied.status, 409);
        assert.equal((await denied.json()).code, "staging_provenance_mismatch");
        assert.equal(await NodeFSP.readFile(file, "utf8"), invalid);
        assert.equal(await NodeFSP.readFile(confirmationPath, "utf8"), confirmation);
        assert.equal(
          await NodeFSP.readFile(confirmationLedger, "utf8"),
          file === confirmationLedger ? invalid : confirmation,
        );
        await expect(
          NodeFSP.stat(NodePath.join(dataDir, "staging", spoofRunId, ".conflict.json")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await NodeFSP.writeFile(file, original);
      }
      const confirmConflictRes = await confirmSpoof(server2.url);
      assert.equal(confirmConflictRes.status, 409);
      assert.equal((await confirmConflictRes.json()).code, "version_already_published");
      assert.equal(
        JSON.parse(
          await NodeFSP.readFile(
            NodePath.join(dataDir, "staging", spoofRunId, ".conflict.json"),
            "utf8",
          ),
        ).existingRunId,
        runA,
      );

      // Same-run interrupted recovery (31009, new version 0.2.1-internal.1) still succeeds 200 across restart!
      server2Closed = true;
      await server2.close();
      const server3 = await relayModule.startRelayServer(baseConfig, {
        hooks: {
          onBeforeWriteCurrentManifest: ({ runId }) => {
            if (runId === "31009" && faultSameRunOnce) {
              faultSameRunOnce = false;
              throw new Error("simulated crash after release swap for same-run recovery");
            }
          },
        },
      });
      let server3Closed = false;
      activeCleanups.push(async () => {
        if (!server3Closed) {
          server3Closed = true;
          await server3.close();
        }
      });
      const repeatedConflict = await confirmSpoof(server3.url);
      assert.equal(repeatedConflict.status, 409);
      assert.equal((await repeatedConflict.json()).code, "version_already_published");
      const sameRunId = "31009";
      const sameRunVersion = "0.2.1-internal.1";
      const sameRunRev = "d".repeat(40);
      const sameBuildJwt = oidc.signJwt({
        environment: "desktop-internal-build",
        run_id: sameRunId,
        sha: sameRunRev,
      });
      const samePublishJwt = oidc.signJwt({
        environment: "desktop-internal-publish",
        run_id: sameRunId,
        sha: sameRunRev,
      });
      await stageRequiredMatrix({
        baseUrl: server3.url,
        runId: sameRunId,
        buildJwt: sameBuildJwt,
        version: sameRunVersion,
        sourceRevision: sameRunRev,
        databaseMigration: 95,
        targetOverrides: {
          "win-x64": { extraFiles: [{ fileName: "latest.yml", body: Buffer.from("original") }] },
        },
      });
      const faultedSameRun = await fetch(`${server3.url}/promote/${sameRunId}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${samePublishJwt}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: sameRunVersion,
          sourceBranch: "develop",
          sourceRevision: sameRunRev,
          databaseMigration: 95,
        }),
      });
      assert.equal(faultedSameRun.status, 500);
      server3Closed = true;
      await server3.close();

      // Exercise both recovery entry points against the same interrupted release before the valid retry.
      const sealPath = NodePath.join(dataDir, "staging", sameRunId, ".promoting.json");
      const provenancePath = NodePath.join(dataDir, "staging", sameRunId, ".provenance.json");
      const releaseMetaPath = NodePath.join(
        dataDir,
        "releases",
        sameRunVersion,
        ".release-meta.json",
      );
      const pointerPath = NodePath.join(dataDir, "current", "internal.json");
      const originalPointer = await NodeFSP.readFile(pointerPath, "utf8");
      const seal = JSON.parse(await NodeFSP.readFile(sealPath, "utf8")) as Record<
        string,
        unknown
      > & {
        targetManifest: { artifacts: Array<{ platform: string; arch: string }> };
      };
      const meta = JSON.parse(await NodeFSP.readFile(releaseMetaPath, "utf8")) as Record<
        string,
        unknown
      >;
      const provenance = JSON.parse(await NodeFSP.readFile(provenancePath, "utf8")) as Record<
        string,
        unknown
      >;
      assert.equal(provenance.version, sameRunVersion);
      assert.equal(provenance.sourceRevision, sameRunRev);
      const retryPromote = (url: string) =>
        fetch(`${url}/promote/${sameRunId}`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${samePublishJwt}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            version: sameRunVersion,
            sourceBranch: "develop",
            sourceRevision: sameRunRev,
            databaseMigration: 95,
          }),
        });
      const verifyDeniedRecovery = async (code: string) => {
        const originalSeal = await NodeFSP.readFile(sealPath, "utf8");
        const originalState = await NodeFSP.readFile(statePath, "utf8");
        const audit = NodePath.join(dataDir, "audit.ndjson");
        const before = await NodeFSP.readFile(audit, "utf8");
        const assertFrozen = async () => {
          assert.equal(await NodeFSP.readFile(pointerPath, "utf8"), originalPointer);
          assert.equal(await NodeFSP.readFile(statePath, "utf8"), originalState);
          assert.equal(await NodeFSP.readFile(sealPath, "utf8"), originalSeal);
          for (const file of [
            NodePath.join(dataDir, "promoted-runs", sameRunId + ".json"),
            NodePath.join(dataDir, "staging", sameRunId, ".promoted.json"),
          ])
            await expect(NodeFSP.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
        };
        const restarted = await relayModule.startRelayServer(baseConfig);
        try {
          const events = (await NodeFSP.readFile(audit, "utf8"))
            .slice(before.length)
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          expect(events).toContainEqual(
            expect.objectContaining({ runId: sameRunId, outcome: "denied", reason: code }),
          );
          await assertFrozen();
          const retry = await retryPromote(restarted.url);
          assert.equal(retry.status, 409);
          assert.equal((await retry.json()).code, code);
          await assertFrozen();
        } finally {
          await restarted.close();
        }
      };
      for (const omitted of seal.targetManifest.artifacts) {
        await NodeFSP.writeFile(
          sealPath,
          JSON.stringify({
            ...seal,
            targetManifest: {
              ...seal.targetManifest,
              artifacts: seal.targetManifest.artifacts.filter(
                (artifact) =>
                  artifact.platform !== omitted.platform || artifact.arch !== omitted.arch,
              ),
            },
          }),
        );
        await verifyDeniedRecovery("missing_required_targets");
      }
      for (const authMode of ["local_test_static", undefined]) {
        await NodeFSP.writeFile(sealPath, JSON.stringify({ ...seal, authMode }));
        await NodeFSP.writeFile(releaseMetaPath, JSON.stringify({ ...meta, authMode }));
        await NodeFSP.writeFile(provenancePath, JSON.stringify({ ...provenance, authMode }));
        await verifyDeniedRecovery("staging_provenance_mismatch");
      }
      await NodeFSP.writeFile(sealPath, JSON.stringify(seal));
      await NodeFSP.writeFile(releaseMetaPath, JSON.stringify(meta));
      await NodeFSP.writeFile(
        provenancePath,
        JSON.stringify({ ...provenance, repository: "other/repository" }),
      );
      await verifyDeniedRecovery("staging_provenance_mismatch");
      await NodeFSP.writeFile(provenancePath, JSON.stringify(provenance));
      for (const change of [
        { manifestSha256: "0".repeat(64) },
        { manifestSha256: undefined },
        { runId: undefined },
        { runId: runA },
        { workflowSha: "a".repeat(40) },
        { sourceRevision: "a".repeat(40) },
        { version: "0.0.1" },
      ]) {
        await NodeFSP.writeFile(releaseMetaPath, JSON.stringify({ ...meta, ...change }));
        await verifyDeniedRecovery("staging_provenance_mismatch");
      }
      await NodeFSP.unlink(releaseMetaPath);
      await verifyDeniedRecovery("staging_provenance_mismatch");
      await NodeFSP.writeFile(releaseMetaPath, JSON.stringify(meta));

      const activeMetaPath = NodePath.join(releaseDir, ".release-meta.json");
      const activeMeta = await NodeFSP.readFile(activeMetaPath, "utf8");
      await NodeFSP.writeFile(
        activeMetaPath,
        JSON.stringify({
          ...JSON.parse(activeMeta),
          formatVersion: undefined,
          manifestSha256: undefined,
        }),
      );
      await verifyDeniedRecovery("staging_provenance_mismatch");
      await NodeFSP.writeFile(activeMetaPath, activeMeta);

      const artifact = seal.targetManifest.artifacts[0];
      assert.ok(artifact && "url" in artifact && typeof artifact.url === "string");
      const artifactPath = NodePath.join(
        dataDir,
        "releases",
        sameRunVersion,
        ...new URL(artifact.url).pathname.split("/").slice(-2).map(decodeURIComponent),
      );
      const bytes = await NodeFSP.readFile(artifactPath);
      const damaged = Buffer.from(bytes);
      damaged.writeUInt8(damaged.readUInt8(0) ^ 0xff);
      for (const corrupt of [damaged, bytes.subarray(1)]) {
        await NodeFSP.writeFile(artifactPath, corrupt);
        await verifyDeniedRecovery("staging_provenance_mismatch");
      }
      await NodeFSP.writeFile(artifactPath, bytes);

      const targetDir = NodePath.join(dataDir, "releases", sameRunVersion, "win-x64");
      const sidecar = NodePath.join(targetDir, "latest.yml");
      for (const changed of ["modified", "short"]) {
        await NodeFSP.writeFile(sidecar, changed);
        await verifyDeniedRecovery("staging_provenance_mismatch");
      }
      await NodeFSP.unlink(sidecar);
      await verifyDeniedRecovery("staging_provenance_mismatch");
      await NodeFSP.writeFile(sidecar, "original");
      const extra = NodePath.join(targetDir, "unexpected.blockmap");
      await NodeFSP.writeFile(extra, "extra");
      await verifyDeniedRecovery("staging_provenance_mismatch");
      await NodeFSP.unlink(extra);

      const withInvalidProvenance = async (verifyDenied: (code: string) => Promise<void>) => {
        await NodeFSP.unlink(provenancePath);
        await verifyDenied("staging_provenance_missing");
        for (const change of [
          { version: undefined },
          { sourceRevision: undefined },
          { version: "0.0.1" },
          { sourceRevision: "a".repeat(40) },
        ]) {
          await NodeFSP.writeFile(provenancePath, JSON.stringify({ ...provenance, ...change }));
          await verifyDenied("staging_provenance_mismatch");
        }
        await NodeFSP.writeFile(provenancePath, JSON.stringify(provenance));
      };
      await withInvalidProvenance(verifyDeniedRecovery);

      // Restoring the installed evidence lets startup publish and settle the pending run.
      const priorPointer = JSON.parse(await NodeFSP.readFile(statePath, "utf8"));
      assert.equal(priorPointer.activeRunId, runA);
      assert.equal(priorPointer.allocatedRuns[sameRunId], meta.sealSeq);
      const server4 = await relayModule.startRelayServer(baseConfig);
      activeCleanups.push(() => server4.close());
      const reconciled = JSON.parse(await NodeFSP.readFile(statePath, "utf8"));
      assert.deepEqual(reconciled, {
        ...priorPointer,
        activeRunId: sameRunId,
        activeVersion: sameRunVersion,
        activeSealSeq: meta.sealSeq,
      });
      const recoveredPointer = await NodeFSP.readFile(pointerPath, "utf8");
      assert.equal(JSON.parse(recoveredPointer).version, sameRunVersion);
      assert.deepEqual(JSON.parse(await NodeFSP.readFile(provenancePath, "utf8")), provenance);
      const recordPaths = [
        NodePath.join(dataDir, "staging", sameRunId, ".promoted.json"),
        NodePath.join(dataDir, "promoted-runs", sameRunId + ".json"),
      ];
      const assertRecoveryFlag = async (pending: boolean) => {
        for (const recordPath of recordPaths) {
          assert.equal(
            JSON.parse(await NodeFSP.readFile(recordPath, "utf8")).recoveredBeforeAck,
            pending,
          );
        }
      };
      await assertRecoveryFlag(true);
      const digest = NodeCrypto.createHash("sha256")
        .update(JSON.stringify(seal.targetManifest))
        .digest("hex");
      for (const record of [
        seal,
        provenance,
        meta,
        ...(await Promise.all(
          recordPaths.map(async (file) => JSON.parse(await NodeFSP.readFile(file, "utf8"))),
        )),
      ]) {
        assert.equal(record.formatVersion, 2);
        assert.equal(record.manifestSha256, digest);
      }
      for (const file of [releaseMetaPath, ...recordPaths, provenancePath]) {
        const original = await NodeFSP.readFile(file, "utf8");
        const stripped = JSON.parse(original);
        delete stripped.manifestSha256;
        await NodeFSP.writeFile(file, JSON.stringify(stripped));
        const denied = await retryPromote(server4.url);
        assert.equal(denied.status, 409);
        assert.equal((await denied.json()).code, "staging_provenance_mismatch");
        await assertRecoveryFlag(true);
        await NodeFSP.writeFile(file, original);
      }
      await withInvalidProvenance(async (code) => {
        const retry = await retryPromote(server4.url);
        assert.equal(retry.status, 409);
        assert.equal((await retry.json()).code, code);
        assert.equal(await NodeFSP.readFile(pointerPath, "utf8"), recoveredPointer);
        await assertRecoveryFlag(true);
      });
      assert.equal((await retryPromote(server4.url)).status, 200);
      await assertRecoveryFlag(false);
    }
  });

  it("freezes both pending runs until the current and previous release owners agree with the pointer", async () => {
    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-pointer-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));
    const { startRelayServer } = await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    );
    const token = "local-pointer-test";
    const config = {
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://updates-internal.example.com",
      dataDir,
      localTestStaticCiOnly: true,
      ciTokenSha256: NodeCrypto.createHash("sha256").update(token).digest("hex"),
    };
    const versionA = "1.0.0";
    const versionB = "2.0.0";
    const sourceRevision = "a".repeat(40);
    const promote = (url: string, runId: string, version: string) =>
      fetch(`${url}/promote/${runId}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          version,
          sourceRevision,
          sourceBranch: "develop",
          databaseMigration: 95,
        }),
      });
    const server = await startRelayServer(config, {
      hooks: {
        onBeforeFinalizePromotedSeal: () => {
          throw new Error("interrupted before finalize");
        },
      },
    });
    try {
      for (const [runId, version] of [
        ["101", versionA],
        ["102", versionB],
        ["103", versionB],
      ] as const) {
        await stageRequiredMatrix({
          baseUrl: server.url,
          runId,
          version,
          buildJwt: token,
          sourceRevision,
          databaseMigration: 95,
        });
        if (runId !== "103") assert.equal((await promote(server.url, runId, version)).status, 500);
      }
    } finally {
      await server.close();
    }
    const statePath = NodePath.join(dataDir, "current", ".pointer-state.json");
    const manifestPath = NodePath.join(dataDir, "current", "internal.json");
    const read = (file: string) => NodeFSP.readFile(file, "utf8");
    const manifest = await read(manifestPath);
    const originalState = await read(statePath);
    const stateB = JSON.parse(originalState);
    const stateA = JSON.stringify({
      ...stateB,
      activeVersion: versionA,
      activeRunId: "101",
      activeSealSeq: stateB.allocatedRuns["101"],
    });
    const pendingPaths = ["101", "102"].map((id) =>
      NodePath.join(dataDir, "staging", id, ".promoting.json"),
    );
    const seals = await Promise.all(pendingPaths.map(read));
    const missing = (file: string) =>
      expect(NodeFSP.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    const auditPath = NodePath.join(dataDir, "audit.ndjson");
    const assertFrozen = async (state: string, current: string | null) => {
      assert.equal(await read(statePath), state);
      if (current === null) await missing(manifestPath);
      else assert.equal(await read(manifestPath), current);
      assert.deepEqual(await Promise.all(pendingPaths.map(read)), seals);
      for (const id of ["101", "102", "103"]) {
        await missing(NodePath.join(dataDir, "promoted-runs", id + ".json"));
        await missing(NodePath.join(dataDir, "staging", id, ".conflict.json"));
        await missing(NodePath.join(dataDir, "staging", id, ".promoted.json"));
      }
      await missing(NodePath.join(dataDir, "staging", "103", ".promoting.json"));
    };
    const verifyRejection = async (state = stateA, current: string | null = manifest) => {
      const before = await read(auditPath);
      const retryServer = await startRelayServer(config);
      try {
        const startup = (await read(auditPath))
          .slice(before.length)
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        for (const id of ["101", "102"]) {
          expect(startup).toContainEqual(
            expect.objectContaining({
              runId: id,
              outcome: "denied",
              reason: "staging_provenance_mismatch",
            }),
          );
        }
        await assertFrozen(state, current);
        for (const [id, version] of [
          ["101", versionA],
          ["102", versionB],
          ["103", versionB],
        ] as const) {
          const retry = await promote(retryServer.url, id, version);
          assert.equal(retry.status, 409);
          assert.equal((await retry.json()).code, "staging_provenance_mismatch");
          await assertFrozen(state, current);
        }
      } finally {
        await retryServer.close();
      }
    };
    const releaseB = NodePath.join(dataDir, "releases", versionB);
    const savedB = NodePath.join(dataDir, "saved-release");
    const metaBPath = NodePath.join(releaseB, ".release-meta.json");
    const metaB = await read(metaBPath);
    await NodeFSP.unlink(manifestPath);
    await NodeFSP.unlink(metaBPath);
    await verifyRejection(originalState, null);
    await missing(metaBPath);
    await NodeFSP.writeFile(metaBPath, metaB);
    await verifyRejection(originalState, null);

    const currentB = JSON.parse(manifest);
    await NodeFSP.writeFile(manifestPath, manifest);
    await NodeFSP.writeFile(
      metaBPath,
      JSON.stringify({ ...JSON.parse(metaB), manifestSha256: undefined }),
    );
    await verifyRejection(originalState, manifest);

    // The pre-digest relay at 66cd923d produced these records at the same interruption point.
    const legacy = JSON.parse(
      await read(NodePath.join(import.meta.dirname, "fixtures", "legacy-relay-promotion.json")),
    );
    assert.deepEqual(currentB, legacy.seal.targetManifest);
    const legacyMetaBytes = JSON.stringify(legacy.meta);
    await NodeFSP.writeFile(metaBPath, legacyMetaBytes);
    seals[1] = JSON.stringify(legacy.seal);
    await NodeFSP.writeFile(pendingPaths[1]!, seals[1]!);
    await NodeFSP.writeFile(
      NodePath.join(dataDir, "staging", "102", ".provenance.json"),
      JSON.stringify(legacy.provenance),
    );
    const invalidManifests = [
      { ...currentB, sourceBranch: "main" },
      { ...currentB, databaseMigration: 96 },
      { ...currentB, channel: "stable" },
      {
        ...currentB,
        artifacts: [
          {
            ...currentB.artifacts[0],
            url: currentB.artifacts[0].url.replace(
              "updates-internal.example.com",
              "mirror.example.com",
            ),
          },
          ...currentB.artifacts.slice(1),
        ],
      },
      { ...currentB, artifacts: currentB.artifacts.slice(1) },
      {
        ...currentB,
        artifacts: [
          { ...currentB.artifacts[0], sha256: "0".repeat(64) },
          ...currentB.artifacts.slice(1),
        ],
      },
    ].map((value) => JSON.stringify(value));
    for (const invalid of invalidManifests) {
      await NodeFSP.writeFile(manifestPath, invalid);
      await verifyRejection(originalState, invalid);
      assert.equal(await read(metaBPath), legacyMetaBytes);
    }
    await NodeFSP.writeFile(manifestPath, manifest);
    await NodeFSP.writeFile(statePath, stateA);
    await NodeFSP.rename(releaseB, savedB);
    await verifyRejection();
    await missing(releaseB);
    await NodeFSP.rename(savedB, releaseB);

    const metaPath = NodePath.join(dataDir, "releases", versionA, ".release-meta.json");
    const meta = await read(metaPath);
    for (const invalid of [
      "{",
      "[]",
      JSON.stringify({ ...JSON.parse(meta), sealSeq: stateB.activeSealSeq }),
    ]) {
      await NodeFSP.writeFile(metaPath, invalid);
      await verifyRejection();
      assert.equal(await read(metaPath), invalid);
    }
    await NodeFSP.writeFile(metaPath, meta);
    const oldOwnerPath = NodePath.join(dataDir, "staging", "101", ".promoted.json");
    await NodeFSP.writeFile(oldOwnerPath, "[]");
    // Even B's recovery must inspect the old owner's record before moving the pointer.
    const blocked = await startRelayServer(config);
    try {
      const retry = await promote(blocked.url, "102", versionB);
      assert.equal(retry.status, 409);
      assert.equal((await retry.json()).code, "staging_provenance_mismatch");
      assert.equal(await read(statePath), stateA);
      assert.deepEqual(await Promise.all(pendingPaths.map(read)), seals);
      assert.equal(await read(oldOwnerPath), "[]");
    } finally {
      await blocked.close();
    }
    await NodeFSP.unlink(oldOwnerPath);
    const restored = await startRelayServer(config);
    try {
      assert.deepEqual(JSON.parse(await read(statePath)), stateB);
      assert.equal(await read(manifestPath), manifest);
      for (const file of pendingPaths) await missing(file);
      const oldLedger = NodePath.join(dataDir, "promoted-runs", "101.json");
      const oldConfirmation = NodePath.join(dataDir, "staging", "101", ".promoted.json");
      const ledgerBefore = await read(oldLedger);
      assert.equal(JSON.parse(ledgerBefore).recoveredBeforeAck, true);
      await NodeFSP.rename(releaseB, savedB);
      const confirmation = await promote(restored.url, "101", versionA);
      assert.equal(confirmation.status, 409);
      assert.equal((await confirmation.json()).code, "staging_provenance_mismatch");
      assert.equal(await read(oldLedger), ledgerBefore);
      assert.equal(await read(oldConfirmation), ledgerBefore);
      await NodeFSP.rename(savedB, releaseB);
      for (const invalid of invalidManifests) {
        await NodeFSP.writeFile(manifestPath, invalid);
        const denied = await promote(restored.url, "101", versionA);
        assert.equal(denied.status, 409);
        assert.equal((await denied.json()).code, "staging_provenance_mismatch");
        assert.equal(await read(oldLedger), ledgerBefore);
        assert.equal(await read(oldConfirmation), ledgerBefore);
        assert.equal(await read(manifestPath), invalid);
      }
      await NodeFSP.writeFile(manifestPath, manifest);
      const [target, name] = new URL(currentB.artifacts[0].url).pathname.split("/").slice(-2);
      assert.ok(target && name);
      const artifactPath = NodePath.join(releaseB, target, decodeURIComponent(name));
      const originalBytes = await NodeFSP.readFile(artifactPath);
      const mutatedBytes = Buffer.from(originalBytes);
      mutatedBytes.writeUInt8(mutatedBytes.readUInt8(0) ^ 0xff, 0);
      await NodeFSP.writeFile(artifactPath, mutatedBytes);
      const corrupt = await promote(restored.url, "101", versionA);
      assert.equal(corrupt.status, 409);
      assert.equal((await corrupt.json()).code, "staging_provenance_mismatch");
      assert.equal(await read(oldLedger), ledgerBefore);
      assert.equal(await read(oldConfirmation), ledgerBefore);
      await NodeFSP.writeFile(artifactPath, originalBytes);
      const oldArtifact = NodePath.join(
        dataDir,
        "releases",
        versionA,
        "win-x64",
        `CoByte-${versionA}-x64.exe`,
      );
      const oldBytes = await NodeFSP.readFile(oldArtifact);
      await NodeFSP.writeFile(oldArtifact, Buffer.alloc(oldBytes.length));
      const oldDenied = await promote(restored.url, "101", versionA);
      assert.equal(oldDenied.status, 409);
      assert.equal((await oldDenied.json()).code, "staging_provenance_mismatch");
      assert.equal(await read(oldLedger), ledgerBefore);
      assert.equal(await read(oldConfirmation), ledgerBefore);
      assert.equal(await read(manifestPath), manifest);
      assert.deepEqual(JSON.parse(await read(statePath)), stateB);
      await NodeFSP.writeFile(oldArtifact, oldBytes);
      // The intermediate relay format stored the digest only in installed metadata.
      await NodeFSP.writeFile(
        metaBPath,
        JSON.stringify({ ...legacy.meta, manifestSha256: JSON.parse(metaB).manifestSha256 }),
      );
      const alteredTimestamp = JSON.stringify({
        ...currentB,
        buildTimestamp: "2000-01-01T00:00:00Z",
      });
      await NodeFSP.writeFile(manifestPath, alteredTimestamp);
      const divergent = await promote(restored.url, "101", versionA);
      assert.equal(divergent.status, 409);
      assert.equal((await divergent.json()).code, "staging_provenance_mismatch");
      assert.equal(await read(oldLedger), ledgerBefore);
      await NodeFSP.writeFile(manifestPath, manifest);
      assert.equal((await promote(restored.url, "101", versionA)).status, 200);
      assert.equal((await promote(restored.url, "102", versionB)).status, 200);
    } finally {
      await restored.close();
    }
  });

  it("reuses the bound fallback timestamp across a restart before the promoting seal", async () => {
    const { startRelayServer } = await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    );
    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-bind-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));
    const token = "local-bind-test";
    const config = {
      dataDir,
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "https://updates-internal.example.com",
      localTestStaticCiOnly: true,
      ciTokenSha256: NodeCrypto.createHash("sha256").update(token).digest("hex"),
    };
    const version = "1.0.0";
    const sourceRevision = "a".repeat(40);
    const promote = (url: string) =>
      fetch(`${url}/promote/101`, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          version,
          sourceRevision,
          sourceBranch: "develop",
          databaseMigration: 95,
        }),
      });
    const first = await startRelayServer(config, {
      hooks: {
        onAfterBindStagingProvenance: () => {
          throw new Error("interrupted before seal");
        },
      },
    });
    const firstTimestamp = "2026-12-08T12:00:00.000Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    activeCleanups.push(async () => {
      vi.useRealTimers();
    });
    vi.setSystemTime(new Date(firstTimestamp));
    try {
      await stageRequiredMatrix({
        baseUrl: first.url,
        runId: "101",
        buildJwt: token,
        version,
        sourceRevision,
        databaseMigration: 95,
        buildTimestamp: null,
      });
      assert.equal((await promote(first.url)).status, 500);
    } finally {
      await first.close();
    }
    const staging = NodePath.join(dataDir, "staging", "101");
    const provenance = JSON.parse(
      await NodeFSP.readFile(NodePath.join(staging, ".provenance.json"), "utf8"),
    );
    assert.equal(provenance.buildTimestamp, firstTimestamp);
    await expect(NodeFSP.stat(NodePath.join(staging, ".promoting.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    const second = await startRelayServer(config);
    try {
      const installer = NodePath.join(staging, "win-x64", `CoByte-${version}-x64.exe`);
      const original = await NodeFSP.readFile(installer);
      await NodeFSP.writeFile(installer, Buffer.alloc(original.length));
      const denied = await promote(second.url);
      assert.equal(denied.status, 409);
      assert.equal((await denied.json()).code, "staging_provenance_mismatch");
      await NodeFSP.writeFile(installer, original);
      assert.equal((await promote(second.url)).status, 200);
      const manifest = JSON.parse(
        await NodeFSP.readFile(NodePath.join(dataDir, "current", "internal.json"), "utf8"),
      );
      assert.equal(manifest.buildTimestamp, firstTimestamp);
      assert.equal(
        NodeCrypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
        provenance.manifestSha256,
      );
    } finally {
      await second.close();
    }
  });

  it("enforces strict mutual exclusion between production OIDC CI auth and isolated local-test static CI auth (R9-2)", async () => {
    const oidc = await startMockOidcServer();
    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r9-2-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));

    const sha256 = (value: string) =>
      NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
    const staticCiToken = "local-test-static-ci-secret";
    const staticCiDigest = sha256(staticCiToken);
    const enrollmentDigest = sha256("enroll-r9-2");

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      resolveRelayConfigFromEnv: (
        env: Record<string, string | undefined>,
      ) => Record<string, unknown>;
      createRelayServer: (config: Record<string, unknown>) => unknown;
      startRelayServer: (
        config: Record<string, unknown>,
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };

    // 1. resolveRelayConfigFromEnv rejects static CI token without local-test opt-in.
    assert.throws(
      () =>
        relayModule.resolveRelayConfigFromEnv({
          INTERNAL_RELAY_DATA_DIR: dataDir,
          INTERNAL_RELAY_PUBLIC_BASE_URL: "https://updates-internal.example.com",
          INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S: enrollmentDigest,
          INTERNAL_RELAY_CI_TOKEN_SHA256: staticCiDigest,
        }),
      /forbidden in production OIDC mode/i,
    );

    // 2. resolveRelayConfigFromEnv rejects static CI token alongside OIDC config even with opt-in.
    assert.throws(
      () =>
        relayModule.resolveRelayConfigFromEnv({
          INTERNAL_RELAY_DATA_DIR: dataDir,
          INTERNAL_RELAY_PUBLIC_BASE_URL: "https://updates-internal.example.com",
          INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S: enrollmentDigest,
          INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY: "true",
          INTERNAL_RELAY_CI_TOKEN_SHA256: staticCiDigest,
          INTERNAL_RELAY_GITHUB_REPOSITORY: "kaku1210/CoByte",
        }),
      /mutually exclusive with OIDC configuration/i,
    );

    // 3. resolveRelayConfigFromEnv rejects local-test opt-in without static CI token.
    assert.throws(
      () =>
        relayModule.resolveRelayConfigFromEnv({
          INTERNAL_RELAY_DATA_DIR: dataDir,
          INTERNAL_RELAY_PUBLIC_BASE_URL: "https://updates-internal.example.com",
          INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY: "true",
        }),
      /requires INTERNAL_RELAY_CI_TOKEN_SHA256/i,
    );

    // 4. createRelayServer enforces the exact same mutual exclusion checks.
    assert.throws(
      () =>
        relayModule.createRelayServer({
          dataDir,
          publicBaseUrl: "https://updates-internal.example.com",
          ciTokenSha256: staticCiDigest,
        }),
      /forbidden in production OIDC mode/i,
    );
    assert.throws(
      () =>
        relayModule.createRelayServer({
          dataDir,
          publicBaseUrl: "https://updates-internal.example.com",
          ciTokenDigests: [staticCiDigest],
        }),
      /forbidden in production OIDC mode/i,
    );
    assert.throws(
      () =>
        relayModule.createRelayServer({
          dataDir,
          publicBaseUrl: "https://updates-internal.example.com",
          localTestStaticCiOnly: true,
          ciTokenSha256: staticCiDigest,
          oidcJwksUrl: oidc.jwksUrl,
        }),
      /mutually exclusive with OIDC configuration/i,
    );

    // 5. Production OIDC mode rejects static bearer tokens on both stage and promote while full OIDC passes
    // and records authMode="oidc" in .provenance.json.
    const oidcDataDir = NodePath.join(dataDir, "oidc-only");
    const oidcServer = await relayModule.startRelayServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: oidcDataDir,
      publicBaseUrl: "https://updates-internal.example.com",
      enrollmentTokenSha256s: [enrollmentDigest],
      oidcJwksUrl: oidc.jwksUrl,
      oidcIssuer: oidc.issuer,
      oidcAudience: oidc.audience,
      githubRepository: "kaku1210/CoByte",
      githubWorkflow: "kaku1210/CoByte/.github/workflows/release.yml",
      buildEnvironment: "desktop-internal-build",
      publishEnvironment: "desktop-internal-publish",
    });
    activeCleanups.push(() => oidcServer.close());

    const staticStageInOidc = await fetch(`${oidcServer.url}/staging/32001/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${staticCiToken}` },
      body: Buffer.from("static-should-fail"),
    });
    assert.equal(staticStageInOidc.status, 401);

    const staticPromoteInOidc = await fetch(`${oidcServer.url}/promote/32001`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${staticCiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "0.3.0-internal.1",
        sourceBranch: "develop",
        sourceRevision: "e".repeat(40),
        databaseMigration: 95,
      }),
    });
    assert.equal(staticPromoteInOidc.status, 401);

    const oidcRev = "e".repeat(40);
    const oidcRunId = "32001";
    const oidcBuildJwt = oidc.signJwt({
      environment: "desktop-internal-build",
      run_id: oidcRunId,
      sha: oidcRev,
    });
    const oidcPublishJwt = oidc.signJwt({
      environment: "desktop-internal-publish",
      run_id: oidcRunId,
      sha: oidcRev,
    });
    await stageRequiredMatrix({
      baseUrl: oidcServer.url,
      runId: oidcRunId,
      buildJwt: oidcBuildJwt,
      version: "0.3.0-internal.1",
      sourceRevision: oidcRev,
      databaseMigration: 95,
    });
    const oidcProvenance = JSON.parse(
      await NodeFSP.readFile(
        NodePath.join(oidcDataDir, "staging", oidcRunId, ".provenance.json"),
        "utf8",
      ),
    ) as { authMode: string; runId: string; workflowSha: string };
    assert.equal(oidcProvenance.authMode, "oidc");
    assert.equal(oidcProvenance.runId, oidcRunId);
    assert.equal(oidcProvenance.workflowSha, oidcRev);

    const oidcPromoteRes = await fetch(`${oidcServer.url}/promote/${oidcRunId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${oidcPublishJwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "0.3.0-internal.1",
        sourceBranch: "develop",
        sourceRevision: oidcRev,
        databaseMigration: 95,
      }),
    });
    assert.equal(oidcPromoteRes.status, 200);

    // 6. Isolated local-test mode (localTestStaticCiOnly=true, zero OIDC config) succeeds, records
    // authMode="local_test_static" in .provenance.json, and rejects mixed-authMode provenance!
    const staticDataDir = NodePath.join(dataDir, "local-static");
    const staticEnvConfig = relayModule.resolveRelayConfigFromEnv({
      INTERNAL_RELAY_HOST: "127.0.0.1",
      INTERNAL_RELAY_PORT: "0",
      INTERNAL_RELAY_DATA_DIR: staticDataDir,
      INTERNAL_RELAY_PUBLIC_BASE_URL: "http://127.0.0.1:8788",
      INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S: enrollmentDigest,
      INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY: "true",
      INTERNAL_RELAY_CI_TOKEN_SHA256: staticCiDigest,
    });
    assert.throws(
      () =>
        relayModule.resolveRelayConfigFromEnv({
          INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY: "true",
          INTERNAL_RELAY_CI_TOKEN_SHA256: staticCiDigest,
          INTERNAL_RELAY_OIDC_CLOCK_SKEW_SECONDS: "0",
        }),
      /mutually exclusive with OIDC configuration/i,
    );
    assert.throws(
      () => relayModule.createRelayServer({ ...staticEnvConfig, oidcClockSkewSeconds: 0 }),
      /mutually exclusive with OIDC configuration/i,
    );
    const staticServer = await relayModule.startRelayServer(staticEnvConfig);
    activeCleanups.push(() => staticServer.close());

    const staticRunId = "32002";
    const staticRev = "f".repeat(40);
    await stageRequiredMatrix({
      baseUrl: staticServer.url,
      runId: staticRunId,
      buildJwt: staticCiToken,
      version: "0.3.1-internal.1",
      sourceRevision: staticRev,
      databaseMigration: 95,
    });
    const staticProvenance = JSON.parse(
      await NodeFSP.readFile(
        NodePath.join(staticDataDir, "staging", staticRunId, ".provenance.json"),
        "utf8",
      ),
    ) as { authMode: string; runId: string };
    assert.equal(staticProvenance.authMode, "local_test_static");
    assert.equal(staticProvenance.runId, staticRunId);

    // Verify a staging dir created under a different authMode is rejected on both stage and promote (409).
    await NodeFSP.mkdir(NodePath.join(staticDataDir, "staging", "32003"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(staticDataDir, "staging", "32003", ".provenance.json"),
      JSON.stringify({
        runId: "32003",
        authMode: "oidc",
        repository: "kaku1210/CoByte",
        workflowSha: staticRev,
        workflowRef: "kaku1210/CoByte/.github/workflows/release.yml@refs/heads/main",
      }),
    );
    const crossModeStage = await fetch(`${staticServer.url}/staging/32003/win-x64/app.exe`, {
      method: "PUT",
      headers: { authorization: `Bearer ${staticCiToken}` },
      body: Buffer.from("cross-mode-stage"),
    });
    assert.equal(crossModeStage.status, 409);

    const crossModePromote = await fetch(`${staticServer.url}/promote/32003`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${staticCiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "0.3.2-internal.1",
        sourceBranch: "develop",
        sourceRevision: staticRev,
        databaseMigration: 95,
      }),
    });
    assert.equal(crossModePromote.status, 409);

    const staticPromoteRes = await fetch(`${staticServer.url}/promote/${staticRunId}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${staticCiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        version: "0.3.1-internal.1",
        sourceBranch: "develop",
        sourceRevision: staticRev,
        databaseMigration: 95,
      }),
    });
    assert.equal(staticPromoteRes.status, 200);
  });

  it("enforces all 6 required targets at startup and rejects reduced target subsets (R9-4)", async () => {
    const dataDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-relay-r9-4-"));
    activeCleanups.push(() => NodeFSP.rm(dataDir, { recursive: true, force: true }));

    const relayModule = (await import(
      NodeURL.pathToFileURL(
        NodePath.resolve(import.meta.dirname, "../infra/internal-release-relay/server.mjs"),
      ).href
    )) as {
      REQUIRED_TARGETS: ReadonlyArray<string>;
      resolveRelayConfigFromEnv: (env: Record<string, string | undefined>) => {
        requiredTargets: ReadonlyArray<string>;
      };
      createRelayServer: (
        config: Record<string, unknown>,
        options?: { unsafeTestRequiredTargets?: ReadonlyArray<string> },
      ) => { config: { requiredTargets: ReadonlyArray<string> } };
    };

    assert.deepStrictEqual(
      [...relayModule.REQUIRED_TARGETS],
      ["darwin/arm64", "darwin/x64", "linux/x64", "linux/arm64", "win32/x64", "win32/arm64"],
    );

    // Omitting ANY single target via INTERNAL_RELAY_REQUIRED_TARGETS must throw at startup.
    for (const omittedTarget of relayModule.REQUIRED_TARGETS) {
      const reduced = relayModule.REQUIRED_TARGETS.filter((entry) => entry !== omittedTarget);
      assert.throws(
        () =>
          relayModule.resolveRelayConfigFromEnv({
            INTERNAL_RELAY_DATA_DIR: dataDir,
            INTERNAL_RELAY_PUBLIC_BASE_URL: "https://updates-internal.example.com",
            INTERNAL_RELAY_REQUIRED_TARGETS: reduced.join(","),
          }),
        new RegExp(`missing: ${omittedTarget.replace("/", "\\/")}`),
      );
      assert.throws(
        () =>
          relayModule.createRelayServer({
            dataDir,
            publicBaseUrl: "https://updates-internal.example.com",
            requiredTargets: reduced,
          }),
        new RegExp(`missing: ${omittedTarget.replace("/", "\\/")}`),
      );
    }

    // Default / complete 6-target config succeeds.
    const defaultCfg = relayModule.resolveRelayConfigFromEnv({
      INTERNAL_RELAY_DATA_DIR: dataDir,
      INTERNAL_RELAY_PUBLIC_BASE_URL: "https://updates-internal.example.com",
    });
    assert.deepStrictEqual(defaultCfg.requiredTargets, [...relayModule.REQUIRED_TARGETS]);

    const fullCfg = relayModule.resolveRelayConfigFromEnv({
      INTERNAL_RELAY_DATA_DIR: dataDir,
      INTERNAL_RELAY_PUBLIC_BASE_URL: "https://updates-internal.example.com",
      INTERNAL_RELAY_REQUIRED_TARGETS: relayModule.REQUIRED_TARGETS.join(","),
    });
    assert.deepStrictEqual(fullCfg.requiredTargets, [...relayModule.REQUIRED_TARGETS]);

    // Test-only escape hatch is only accepted via internalOptions.unsafeTestRequiredTargets (never env).
    const testSubset = relayModule.createRelayServer(
      {
        dataDir,
        publicBaseUrl: "https://updates-internal.example.com",
      },
      { unsafeTestRequiredTargets: ["win32/x64"] },
    );
    assert.deepStrictEqual(testSubset.config.requiredTargets, ["win32/x64"]);
  });
});
