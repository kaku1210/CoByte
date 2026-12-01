// @effect-diagnostics nodeBuiltinImport:off -- The host owns relay configuration and serves its local PWA build.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { AuthAccessWriteScope } from "@cobyte/contracts";
import type { RemoteGateway } from "@cobyte/plugin-remote-gateway";
import { decodeRemoteBody, encodeRemoteReply } from "@cobyte/surface-bridge/transport";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import { DESKTOP_RENDERER_ORIGINS } from "../httpCors.ts";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment, ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { requestUrl } from "../requestUrl.ts";
import { PluginControlPlane } from "./PluginControlPlane.ts";
import { checkLoopbackOriginAndProxy } from "./PluginWebhookHttp.ts";
import { makeRemoteOrchestration } from "./RemoteOrchestration.ts";
import { RemoteThumbnailCache } from "./RemoteThumbnailCache.ts";

const RELAY_URL_SECRET_NAME = "remote-gateway-relay-url";
const RELAY_HOST_TOKEN_SECRET_NAME = "remote-gateway-relay-host-token";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function normalizeRelayWebSocketUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) throw new Error("Invalid secure relay URL.");
  const url = new URL(trimmed);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "wss:" && !(loopback && url.protocol === "ws:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["/", "/v1/host/connect"].includes(url.pathname)
  ) {
    throw new Error("Invalid secure relay URL.");
  }
  return url.origin;
}

const headers = {
  "Cache-Control": "no-store, no-transform",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const json = (value: unknown, status = 200) => Response.jsonUnsafe(value, { status, headers });
const publicPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
const framePolicy =
  "default-src 'none'; script-src 'self' blob:; connect-src 'none'; img-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const mime: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function responseError(error: unknown) {
  const status =
    error instanceof Error &&
    "status" in error &&
    typeof error.status === "number" &&
    [400, 401, 403, 404, 409, 410, 413, 429, 503].includes(error.status)
      ? error.status
      : 400;
  return json({ error: "Remote request refused." }, status);
}

function distDirectory(configured: string | undefined) {
  const root = process.env.COBYTE_REMOTE_DIST;
  if (root) return NodePath.resolve(root);
  if (configured && NodePath.basename(configured) === "client")
    return NodePath.join(configured, "remote");
  return NodePath.resolve(import.meta.dirname, "../../../remote/dist");
}

const routes = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth;
  const plane = yield* PluginControlPlane;
  const config = yield* ServerConfig;
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment);
  const serverIdentity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
  const secretStore = yield* Effect.serviceOption(ServerSecretStore);
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  const readSecretString = async (name: string): Promise<string | undefined> => {
    if (Option.isNone(secretStore)) return undefined;
    const raw = await run(
      secretStore.value.get(name).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    if (Option.isNone(raw) || raw.value.byteLength === 0) return undefined;
    try {
      const value = textDecoder.decode(raw.value).trim();
      return value.length > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  };

  const writeSecretString = async (name: string, value: string | null) => {
    if (Option.isNone(secretStore)) {
      throw new Error("Server secret store unavailable.");
    }
    if (value === null || value.trim().length === 0) {
      await run(secretStore.value.remove(name));
      return;
    }
    await run(secretStore.value.set(name, textEncoder.encode(value.trim())));
  };

  const resolveHostInfo = async () => {
    if (Option.isSome(serverEnvironment)) {
      const descriptor = await run(serverEnvironment.value.getDescriptor);
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
      };
    }
    if (Option.isSome(serverIdentity)) {
      const environmentId = await run(serverIdentity.value.getEnvironmentId);
      return { environmentId, label: "CoByte Host" };
    }
    return { environmentId: "local", label: "CoByte Host" };
  };

  const resolveRelayConfig = async () => {
    const storedUrl = await readSecretString(RELAY_URL_SECRET_NAME);
    const storedToken = await readSecretString(RELAY_HOST_TOKEN_SECRET_NAME);
    const envUrl = process.env.COBYTE_REMOTE_RELAY_URL?.trim() || undefined;
    const envToken = process.env.COBYTE_RELAY_HOST_TOKEN?.trim() || undefined;
    return {
      url: storedUrl ?? envUrl,
      hostToken: storedToken ?? envToken,
      source:
        storedUrl || storedToken
          ? ("stored" as const)
          : envUrl || envToken
            ? ("env" as const)
            : ("none" as const),
    };
  };

  const adapter = makeRemoteOrchestration(
    yield* OrchestratorV2,
    yield* OrchestrationEventStore,
    yield* ProjectStore.ProjectStoreV2,
    config.attachmentsDir,
    resolveHostInfo,
  );
  const thumbnails = new RemoteThumbnailCache(
    NodePath.join(config.providerStatusCacheDir, "thumbs"),
  );
  let current: RemoteGateway | undefined;
  let epoch = 0;
  let routeToken = "";
  const audit = (event: string, deviceId?: string) =>
    run(
      plane.approvals.recordAudit({
        event,
        pluginId: "builtin.remote-gateway",
        ...(deviceId ? { deviceId } : {}),
      }),
    );

  const buildStatus = async () => {
    const baseStatus = current?.status() ?? { enabled: false, devices: [] };
    const relayConfig = await resolveRelayConfig();
    const tunnel = "relayState" in baseStatus ? baseStatus.relayState : undefined;
    const host = await resolveHostInfo().catch(() => undefined);
    const relayState = !baseStatus.enabled
      ? "disabled"
      : (tunnel?.state ?? (relayConfig.url ? "disconnected" : "disabled"));
    return {
      enabled: baseStatus.enabled,
      devices: baseStatus.devices,
      relay: {
        configured: Boolean(relayConfig.url),
        hasHostToken: Boolean(relayConfig.hostToken),
        url: relayConfig.url ?? null,
        state: relayState,
        connected: relayState === "connected",
        ...(tunnel?.lastError ? { lastError: tunnel.lastError } : {}),
      },
      ...(host
        ? {
            host: {
              environmentId: host.environmentId,
              label: host.label,
            },
          }
        : {}),
    };
  };

  const startRelayTunnel = async (gateway: RemoteGateway, relayUrl: string, hostToken: string) => {
    routeToken = NodeCrypto.randomBytes(32).toString("base64url");
    await gateway.startRelay({
      url: relayUrl,
      hostToken,
      routeToken,
      authorizeEgress: async (url) => {
        if (
          !plane.kernel.egress.evaluateRequest({
            pluginId: "builtin.remote-gateway",
            url,
            method: "GET",
          }).allowed
        ) {
          await audit("remote.relay.blocked");
          throw new Error("Relay denied by host policy.");
        }
      },
    });
  };

  const pause = async () => {
    epoch++;
    const gateway = current;
    current = undefined;
    routeToken = "";
    if (gateway) await gateway.pause();
  };
  const id = "builtin.remote-gateway";
  const setPlugin = (enabled: boolean) =>
    run(
      plane.setPluginEnabled({
        pluginId: id,
        enabled,
        actor: { kind: "host-client", actorId: "remote-control" },
      }),
    );
  const unsubscribe = plane.onPluginsSynced((state) => {
    if (current && !state.enabledByPlugin[id])
      void pause().catch(() => run(Effect.logError("Remote gateway audit write failed.")));
  });
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      unsubscribe();
      await pause();
    }),
  );

  async function control(body: unknown, base: string) {
    if (!body || typeof body !== "object" || !("action" in body))
      throw new Error("Invalid action.");
    if (body.action === "status") return buildStatus();
    if (body.action === "configure-relay") {
      const recordBody = body as Record<string, unknown>;
      const rawUrl = recordBody.relayUrl;
      const nextUrl =
        rawUrl === null || rawUrl === ""
          ? null
          : typeof rawUrl === "string"
            ? normalizeRelayWebSocketUrl(rawUrl)
            : (() => {
                throw new Error("Invalid relay URL.");
              })();
      await writeSecretString(RELAY_URL_SECRET_NAME, nextUrl);
      if (recordBody.clearHostToken === true) {
        await writeSecretString(RELAY_HOST_TOKEN_SECRET_NAME, null);
      } else if (
        typeof recordBody.hostToken === "string" &&
        recordBody.hostToken.trim().length > 0
      ) {
        const token = recordBody.hostToken.trim();
        if (token.length < 32 || token.length > 256 || /\s/u.test(token)) {
          throw new Error("Relay host token must be 32-256 non-whitespace characters.");
        }
        await writeSecretString(RELAY_HOST_TOKEN_SECRET_NAME, token);
      }
      await audit("remote.relay.configured");
      const gateway = current;
      if (gateway) {
        const relayConfig = await resolveRelayConfig();
        if (relayConfig.url) {
          if (!relayConfig.hostToken) throw new Error("Relay host token required.");
          await startRelayTunnel(gateway, relayConfig.url, relayConfig.hostToken);
        } else {
          routeToken = "";
          gateway.stopRelay();
        }
      }
      return buildStatus();
    }
    if (body.action === "pause") {
      await pause();
      await setPlugin(false);
      return buildStatus();
    }
    if (body.action === "enable") {
      if (current) return buildStatus();
      const generation = ++epoch;
      const { RemoteGateway } = await import("@cobyte/plugin-remote-gateway");
      if (generation !== epoch) throw new Error("Superseded.");
      const enabled = await setPlugin(true);
      if (enabled.status !== "applied" || generation !== epoch)
        throw new Error("Activation superseded.");
      const gateway = new RemoteGateway({
        ...adapter,
        audit,
        thumbnails,
      });
      gateway.enable();
      current = gateway;
      try {
        await audit("remote.enabled");
        if (current !== gateway) throw new Error("Superseded.");
        const relayConfig = await resolveRelayConfig();
        if (relayConfig.url) {
          if (!relayConfig.hostToken) throw new Error("Relay host token required.");
          await startRelayTunnel(gateway, relayConfig.url, relayConfig.hostToken);
        }
        if (current !== gateway) throw new Error("Superseded.");
        return buildStatus();
      } catch (error) {
        if (current === gateway) {
          await pause();
          await setPlugin(false);
        }
        throw error;
      }
    }
    const gateway = current;
    if (!gateway) throw new Error("Remote access is disabled.");
    if (body.action === "invite") {
      const invite = await gateway.invite();
      const host = await resolveHostInfo().catch(() => undefined);
      const relayConfig = await resolveRelayConfig();
      const fragment = new URLSearchParams({
        code: invite.code,
        hostKey: invite.hostKey,
        signingKey: invite.signingKey,
        expiresAt: String(invite.expiresAt),
      });
      if (routeToken) fragment.set("routeToken", routeToken);
      if (host?.label) fragment.set("hostLabel", host.label);
      if (host?.environmentId) fragment.set("environmentId", host.environmentId);
      const relay = relayConfig.url;
      const clientUrl = new URL(
        process.env.COBYTE_REMOTE_CLIENT_URL ??
          (relay
            ? new URL(relay.replace(/^ws/, "http")).origin + "/"
            : new URL("/remote/", base).href),
      );
      if (
        clientUrl.username ||
        clientUrl.password ||
        clientUrl.search ||
        clientUrl.hash ||
        !(
          clientUrl.protocol === "https:" ||
          (clientUrl.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(clientUrl.hostname))
        )
      )
        throw new Error("Trusted HTTPS client origin required.");
      return { fragment: fragment.toString(), clientOrigin: clientUrl.href };
    }
    if (!("deviceId" in body) || typeof body.deviceId !== "string")
      throw new Error("Device required.");
    if (body.action === "kick") await gateway.kick(body.deviceId);
    else if (
      body.action === "confirm" &&
      "sas" in body &&
      typeof body.sas === "string" &&
      (!("access" in body) || body.access === "read" || body.access === "chat")
    )
      await gateway.confirm(
        body.deviceId,
        body.sas,
        "access" in body && body.access === "read" ? "read" : "chat",
      );
    else throw new Error("Invalid action.");
    return buildStatus();
  }

  const admin = HttpRouter.add(
    "POST",
    "/api/remote/control",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!checkLoopbackOriginAndProxy(request, request.headers).ok) return json({}, 403);
      const origin = request.headers.origin;
      const url = requestUrl(request);
      if (
        Option.isNone(url) ||
        (origin &&
          origin !== url.value.origin &&
          !DESKTOP_RENDERER_ORIGINS.some((o) => o === origin))
      )
        return json({}, 403);
      if (!/^Bearer /iu.test(request.headers.authorization ?? "")) return json({}, 403);
      if (request.headers["content-type"]?.split(";")[0]?.toLowerCase() !== "application/json")
        return json({}, 415);
      const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
      if (
        Option.isNone(session) ||
        session.value.subject !== "desktop-bootstrap" ||
        !session.value.scopes.includes(AuthAccessWriteScope)
      )
        return json({}, 403);
      const body = yield* request.json.pipe(
        Effect.option,
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(2048)),
      );
      if (Option.isNone(body)) return json({}, 400);
      return yield* Effect.tryPromise({
        try: () => control(body.value, url.value.origin),
        catch: responseError,
      }).pipe(
        Effect.map((v) => json(v)),
        Effect.catch((e) => Effect.succeed(e)),
      );
    }),
  );

  const ingress = Effect.fn("RemoteGateway.ingress")(function* (stream: boolean) {
    const gateway = current;
    if (!gateway) return json({}, 403);
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (
      !["application/octet-stream", "application/json"].includes(
        request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "",
      )
    )
      return json({}, 415);
    const body = yield* request.arrayBuffer.pipe(
      Effect.flatMap((buffer) =>
        Effect.try({ try: () => decodeRemoteBody(new Uint8Array(buffer)), catch: responseError }),
      ),
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(524288)),
      Effect.option,
    );
    if (Option.isNone(body)) return json({}, 400);
    if (!stream)
      return yield* Effect.tryPromise({
        try: async () => {
          const reply = await gateway.handle(body.value.wire);
          return body.value.compact
            ? Response.uint8Array(encodeRemoteReply(reply), {
                headers,
                contentType: "application/octet-stream",
              })
            : json(reply);
        },
        catch: responseError,
      }).pipe(Effect.catch((e) => Effect.succeed(e)));
    // @effect-diagnostics-next-line abortControllerInEffect:off -- The HTTP response body owns cancellation after the route returns.
    const controller = new AbortController();
    const admitted = yield* Effect.tryPromise({
      try: () => gateway.openEvents(body.value.wire, controller.signal),
      catch: responseError,
    }).pipe(Effect.result);
    if (admitted._tag === "Failure") return admitted.failure;
    const iterator = admitted.success;
    const source = Stream.fromReadableStream({
      evaluate: () => {
        return new ReadableStream<Uint8Array>({
          async pull(sink) {
            const item = await iterator.next();
            if (item.done) sink.close();
            else
              sink.enqueue(
                new TextEncoder().encode("data: " + JSON.stringify(item.value) + "\n\n"),
              );
          },
          async cancel() {
            controller.abort();
            await iterator.return?.();
          },
        });
      },
      onError: (error) => error,
    });
    return Response.stream(source, {
      contentType: "text/event-stream",
      headers: { ...headers, "X-Accel-Buffering": "no" },
    });
  });

  const files = HttpRouter.add(
    "GET",
    "/remote/*",
    Effect.gen(function* () {
      if (!current) return Response.empty({ status: 404 });
      const req = yield* HttpServerRequest.HttpServerRequest;
      const url = requestUrl(req);
      if (Option.isNone(url)) return Response.empty({ status: 400 });
      const relative = url.value.pathname.slice("/remote/".length) || "index.html";
      if (
        !/^(?:assets\/[\w.-]+|index\.html|icon\.svg|icon-\d+\.png|manifest\.webmanifest|module\.html|module-frame\.js|offline-worker\.js)$/u.test(
          relative,
        )
      )
        return Response.empty({ status: 404 });
      const root = distDirectory(config.staticDir);
      const file = yield* Effect.tryPromise({
        try: () => NodeFSP.readFile(NodePath.join(root, relative)),
        catch: () => "asset_unavailable" as const,
      }).pipe(Effect.option);
      if (Option.isNone(file)) return Response.empty({ status: 404 });
      return Response.uint8Array(file.value, {
        contentType: mime[NodePath.extname(relative)] ?? "application/octet-stream",
        headers: {
          ...headers,
          "Content-Security-Policy": relative === "module.html" ? framePolicy : publicPolicy,
        },
      });
    }),
  );
  return Layer.mergeAll(
    admin,
    files,
    HttpRouter.add("POST", "/v1/remote/exchange", ingress(false)),
    HttpRouter.add("POST", "/v1/remote/events", ingress(true)),
  );
});

export const routeLayer = Layer.unwrap(routes).pipe(Layer.provide(ProjectStore.layer));
