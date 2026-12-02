// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Exercise real Node HTTP trickle server timeouts in unit test.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "vite-plus/test";
import { beginPair, sealRequest } from "@cobyte/surface-bridge/remote";
import {
  RemoteGateway,
  classifyRelayTransportKind,
  runRemoteGatewayDiagnostics,
  sanitizeDiagnosticEndpoint,
  validateRelayUrlPolicy,
  type DiagnosticHttpProbe,
} from "./index.ts";

describe("remote gateway multi-transport diagnostics", () => {
  it("sanitizes endpoints, validates relay WSS/origin policies, and identifies relay implementations from explicit markers", () => {
    expect(
      sanitizeDiagnosticEndpoint(
        "wss://user:pass@relay.example.com/v1/host/connect?token=secret#frag",
      ),
    ).toBe("wss://relay.example.com");
    expect(sanitizeDiagnosticEndpoint("javascript:alert(1)")).toBeNull();

    expect(validateRelayUrlPolicy("wss://cobyte-relay.example.workers.dev")).toMatchObject({
      valid: true,
      wsOrigin: "wss://cobyte-relay.example.workers.dev",
      httpOrigin: "https://cobyte-relay.example.workers.dev",
      tlsRequired: true,
    });
    expect(validateRelayUrlPolicy("ws://127.0.0.1:8787")).toMatchObject({
      valid: true,
      wsOrigin: "ws://127.0.0.1:8787",
      httpOrigin: "http://127.0.0.1:8787",
      tlsRequired: false,
    });
    expect(validateRelayUrlPolicy("ws://relay.example.com")).toMatchObject({ valid: false });
    expect(validateRelayUrlPolicy("wss://relay.example.com/?token=leak")).toMatchObject({
      valid: false,
    });

    expect(classifyRelayTransportKind("wss://my-relay.demo.workers.dev")).toBe("cloudflare-relay");
    expect(
      classifyRelayTransportKind("wss://relay.example.com", {
        "x-cobyte-relay-impl": "cloudflare-worker",
      }),
    ).toBe("cloudflare-relay");
    // A Go relay behind Cloudflare CDN carries cf-ray, so explicit x-cobyte-relay-impl must win.
    expect(
      classifyRelayTransportKind("wss://relay.example.com", {
        "x-cobyte-relay-impl": "go",
        "cf-ray": "9abc-SJC",
        server: "cloudflare",
      }),
    ).toBe("go-relay");
    // Without an explicit marker or workers.dev/pages.dev domain, generic cf-ray must not misclassify Go relays.
    expect(classifyRelayTransportKind("wss://relay.example.com", { "cf-ray": "9abc-SJC" })).toBe(
      "go-relay",
    );
    expect(classifyRelayTransportKind("wss://relay.example.com", { server: "Caddy" })).toBe(
      "go-relay",
    );
  });

  it("probes advertised LAN, Cloudflare relay, Go relay, and Tailscale descriptor while verifying E2EE/PoP/kill-switch and emitting zero plaintext secrets", async () => {
    const gateway = new RemoteGateway({
      audit: async () => {},
      dispatch: async () => ({ ok: true }),
    });
    gateway.enable();
    const invite = await gateway.invite();
    const pair = await beginPair(invite);
    await gateway.handle(pair.hello);
    await gateway.confirm(pair.session.deviceId, pair.sas, "chat");
    await gateway.handle(await sealRequest(pair.session, "pair.confirm", { sas: pair.sas }));

    const pendingInvite = await gateway.invite();
    const pendingPair = await beginPair(pendingInvite);
    await gateway.handle(pendingPair.hello);

    const probeHttp: DiagnosticHttpProbe = async (req) => {
      if (req.url === "https://192.168.1.50:3773/remote/") {
        return {
          ok: true,
          status: 200,
          headers: {
            "content-security-policy":
              "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
          },
          bodyText: "<!doctype html>",
          rttMs: 2.4,
        };
      }
      if (req.url === "https://relay.example.workers.dev/healthz") {
        return {
          ok: true,
          status: 200,
          headers: {
            "cache-control": "no-store",
            "content-security-policy": "default-src 'self'",
            "x-cobyte-relay-impl": "cloudflare-worker",
            "cf-ray": "abc123-LAX",
          },
          bodyText: "ok\n",
          rttMs: 28.5,
        };
      }
      if (req.url === "https://relay.example.workers.dev/healthz?probe=1") {
        return { ok: false, status: 400, headers: {}, bodyText: "", rttMs: 21.1 };
      }
      if (
        req.url === "https://relay.example.workers.dev/v1/remote/exchange" &&
        req.method === "OPTIONS"
      ) {
        return { ok: false, status: 405, headers: {}, bodyText: "", rttMs: 22.0 };
      }
      if (
        req.url === "https://relay.example.workers.dev/v1/host/connect" &&
        req.method === "POST"
      ) {
        return { ok: false, status: 405, headers: {}, bodyText: "", rttMs: 23.0 };
      }
      if (req.url === "https://devbox.tailnet.ts.net/.well-known/cobyte/environment") {
        return {
          ok: true,
          status: 200,
          headers: { "content-type": "application/json" },
          bodyText: JSON.stringify({ environmentId: "env-local-1" }),
          rttMs: 9.2,
        };
      }
      return { ok: false, status: 0, headers: {}, bodyText: "", rttMs: 0, error: "Unexpected URL" };
    };

    const report = await runRemoteGatewayDiagnostics({
      gateway,
      baseOrigin: "http://127.0.0.1:3773",
      lanEndpoints: ["https://192.168.1.50:3773/"],
      expectedEnvironmentId: "env-local-1",
      egressGuardEnforced: true,
      relay: {
        url: "wss://relay.example.workers.dev",
        hasHostToken: true,
        state: "connected",
        connected: true,
      },
      tailscale: {
        available: true,
        running: true,
        magicDnsName: "devbox.tailnet.ts.net",
        httpsServeEnabled: true,
        serveEndpoint: "https://devbox.tailnet.ts.net/",
      },
      authorizeEgress: async () => ({ allowed: true }),
      probeHttp,
    });

    expect(report.gatewayEnabled).toBe(true);
    expect(report.pairedDeviceCount).toBe(1);
    expect(report.pendingDeviceCount).toBe(1);
    expect(report.activeStreamCount).toBe(0);
    expect(report.security).toEqual({
      e2eeReady: true,
      popReady: true,
      killSwitchReady: true,
      originPolicyCompliant: true,
      egressGuardEnforced: true,
      zeroPlaintextSecrets: true,
    });

    const byKind = new Map(report.transports.map((t) => [t.kind, t]));
    expect(byKind.get("lan-direct")).toMatchObject({
      configured: true,
      reachable: true,
      status: "ready",
      endpoint: "https://192.168.1.50:3773",
      rttMs: 2.4,
      tlsRequired: true,
      originPolicyCompliant: true,
      wssHandshakeCompliant: null,
    });
    expect(byKind.get("cloudflare-relay")).toMatchObject({
      configured: true,
      reachable: true,
      status: "ready",
      endpoint: "wss://relay.example.workers.dev",
      rttMs: 28.5,
      originPolicyCompliant: true,
      wssHandshakeCompliant: true,
    });
    expect(byKind.get("go-relay")).toMatchObject({
      configured: false,
      reachable: false,
      status: "unconfigured",
      endpoint: null,
    });
    expect(byKind.get("tailscale")).toMatchObject({
      configured: true,
      reachable: true,
      status: "ready",
      endpoint: "https://devbox.tailnet.ts.net",
      rttMs: 9.2,
      originPolicyCompliant: true,
    });

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(invite.code);
    expect(serialized).not.toContain(pendingInvite.code);
    expect(serialized).not.toContain(pendingPair.sas);
    expect(serialized).not.toContain("hostToken");
    expect(serialized).not.toContain("routeToken");
  });

  it("flags plain HTTP LAN endpoints, unverified disconnected WSS, mismatched Tailscale descriptors, and non-enforced egress policy", async () => {
    const gateway = new RemoteGateway({
      audit: async () => {},
      dispatch: async () => ({ ok: true }),
    });
    gateway.enable();

    const probeHttp: DiagnosticHttpProbe = async (req) => {
      if (req.url === "http://192.168.1.50:3773/remote/") {
        return {
          ok: true,
          status: 200,
          headers: { "content-security-policy": "default-src 'self'; frame-ancestors 'none'" },
          bodyText: "<!doctype html>",
          rttMs: 1.5,
        };
      }
      if (req.url === "https://relay.example.com/healthz") {
        return {
          ok: true,
          status: 200,
          headers: {
            "cache-control": "no-store",
            "content-security-policy": "default-src 'self'",
            "x-cobyte-relay-impl": "go",
          },
          bodyText: "ok\n",
          rttMs: 14,
        };
      }
      if (req.url === "https://relay.example.com/healthz?probe=1") {
        return { ok: false, status: 400, headers: {}, bodyText: "", rttMs: 12 };
      }
      if (req.method === "OPTIONS" || req.method === "POST") {
        return { ok: false, status: 405, headers: {}, bodyText: "", rttMs: 12 };
      }
      if (req.url === "https://devbox.tailnet.ts.net/.well-known/cobyte/environment") {
        return {
          ok: false,
          status: 404,
          headers: {},
          bodyText: "Not Found",
          rttMs: 8,
        };
      }
      return { ok: false, status: 0, headers: {}, bodyText: "", rttMs: 0, error: "Unexpected URL" };
    };

    const report = await runRemoteGatewayDiagnostics({
      gateway,
      baseOrigin: "http://127.0.0.1:3773",
      lanEndpoints: ["http://192.168.1.50:3773/"],
      expectedEnvironmentId: "env-local-1",
      egressGuardEnforced: false,
      relay: {
        url: "wss://relay.example.com",
        hasHostToken: true,
        state: "disconnected",
        connected: false,
      },
      tailscale: {
        available: true,
        running: true,
        magicDnsName: "devbox.tailnet.ts.net",
        httpsServeEnabled: true,
        serveEndpoint: "https://devbox.tailnet.ts.net/",
      },
      authorizeEgress: async () => ({ allowed: true }),
      probeHttp,
    });

    expect(report.security.egressGuardEnforced).toBe(false);
    expect(report.security.originPolicyCompliant).toBe(false);

    const byKind = new Map(report.transports.map((t) => [t.kind, t]));
    // Plain HTTP LAN endpoint must be marked non-compliant and degraded.
    expect(byKind.get("lan-direct")).toMatchObject({
      endpoint: "http://192.168.1.50:3773",
      reachable: true,
      status: "degraded",
      tlsRequired: true,
      originPolicyCompliant: false,
    });
    // HTTP 405 on /v1/host/connect does NOT prove WSS when the host tunnel is disconnected.
    expect(byKind.get("go-relay")).toMatchObject({
      endpoint: "wss://relay.example.com",
      reachable: true,
      status: "degraded",
      originPolicyCompliant: true,
      wssHandshakeCompliant: null,
    });
    // HTTP 404 from another service on Tailscale Serve must NOT be marked ready.
    expect(byKind.get("tailscale")).toMatchObject({
      endpoint: "https://devbox.tailnet.ts.net",
      reachable: true,
      status: "degraded",
    });
    expect(byKind.get("tailscale")?.detail).toContain("HTTP 404");

    // Loopback-only mode must label itself explicitly as loopback-only.
    const loopbackOnly = await runRemoteGatewayDiagnostics({
      gateway,
      baseOrigin: "http://127.0.0.1:3773",
      lanEndpoints: [],
      expectedEnvironmentId: "env-local-1",
      egressGuardEnforced: true,
      tailscale: {
        available: true,
        running: true,
        magicDnsName: "devbox.tailnet.ts.net",
        httpsServeEnabled: true,
        serveEndpoint: "https://devbox.tailnet.ts.net/",
      },
      authorizeEgress: async () => ({ allowed: true }),
      probeHttp: async (req) => {
        if (req.url === "https://devbox.tailnet.ts.net/.well-known/cobyte/environment") {
          return {
            ok: true,
            status: 200,
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({ environmentId: "env-other-host" }),
            rttMs: 5.0,
          };
        }
        return {
          ok: req.url === "http://127.0.0.1:3773/remote/",
          status: 200,
          headers: { "content-security-policy": "default-src 'self'; frame-ancestors 'none'" },
          bodyText: "<!doctype html>",
          rttMs: 1.0,
        };
      },
    });
    const loopbackLan = loopbackOnly.transports.find((t) => t.kind === "lan-direct");
    expect(loopbackLan).toMatchObject({
      endpoint: "http://127.0.0.1:3773",
      status: "ready",
      originPolicyCompliant: true,
    });
    expect(loopbackLan?.detail).toContain("Loopback-only");
    const mismatchedTailscale = loopbackOnly.transports.find((t) => t.kind === "tailscale");
    expect(mismatchedTailscale).toMatchObject({
      status: "degraded",
    });
    expect(mismatchedTailscale?.detail).toContain("different CoByte host environment");
  });

  it("enforces wall-clock probe deadlines on trickling servers and blocks literal metadata IPs before connecting", async () => {
    const gateway = new RemoteGateway({
      audit: async () => {},
      dispatch: async () => ({ ok: true }),
    });
    gateway.enable();

    const trickleServer = NodeHttp.createServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Content-Security-Policy": "default-src 'self'",
      });
      res.write("a");
      const timer = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write("b");
        }
      }, 60);
      res.on("close", () => clearInterval(timer));
    });

    await new Promise<void>((resolve) => trickleServer.listen(0, "127.0.0.1", resolve));
    const addr = trickleServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const report = await runRemoteGatewayDiagnostics({
        gateway,
        baseOrigin: `http://127.0.0.1:${port}`,
        lanEndpoints: [],
        probeTimeoutMs: 250,
        egressGuardEnforced: true,
        authorizeEgress: async () => ({ allowed: true }),
      });
      const lan = report.transports.find((t) => t.kind === "lan-direct");
      expect(lan).toMatchObject({
        reachable: false,
        status: "unreachable",
      });
      expect(lan?.detail).toContain("Probe timed out");

      // Literal metadata IP must be rejected before any socket connect even without DNS lookup.
      const metadataReport = await runRemoteGatewayDiagnostics({
        gateway,
        baseOrigin: "http://127.0.0.1:1",
        lanEndpoints: ["https://169.254.169.254:443"],
        probeTimeoutMs: 250,
        egressGuardEnforced: true,
        authorizeEgress: async () => ({ allowed: true }),
      });
      const metaLan = metadataReport.transports.find((t) => t.kind === "lan-direct");
      expect(metaLan).toMatchObject({
        reachable: false,
        status: "unreachable",
      });
      expect(metaLan?.detail).toContain("Blocked link-local/metadata IP destination");
    } finally {
      trickleServer.closeAllConnections();
      await new Promise<void>((resolve) => trickleServer.close(() => resolve()));
    }
  });

  it("reports egress-guard denials, non-compliant relays, and unavailable Tailscale honestly", async () => {
    const blockedReport = await runRemoteGatewayDiagnostics({
      gateway: undefined,
      baseOrigin: "http://127.0.0.1:3773",
      egressGuardEnforced: true,
      relay: {
        url: "wss://blocked-relay.example.com",
        hasHostToken: true,
      },
      tailscale: {
        available: false,
        running: null,
        magicDnsName: null,
        httpsServeEnabled: null,
      },
      authorizeEgress: async (_url, channel) =>
        channel === "go-relay" || channel === "cloudflare-relay"
          ? { allowed: false, reason: "domain_not_allowlisted" }
          : { allowed: true },
      probeHttp: async () => ({
        ok: false,
        status: 404,
        headers: {},
        bodyText: "",
        rttMs: 1.1,
      }),
    });

    const byKind = new Map(blockedReport.transports.map((t) => [t.kind, t]));
    expect(byKind.get("lan-direct")).toMatchObject({
      reachable: true,
      status: "degraded",
      originPolicyCompliant: true,
    });
    expect(byKind.get("go-relay")).toMatchObject({
      configured: true,
      reachable: false,
      status: "unreachable",
      wssHandshakeCompliant: false,
      detail: "Blocked by host Egress Guard (domain_not_allowlisted)",
    });
    expect(byKind.get("tailscale")).toMatchObject({
      configured: false,
      reachable: false,
      status: "unavailable",
    });

    // Simulate a misconfigured relay that accepts query strings and leaks wildcard CORS.
    const badPolicyReport = await runRemoteGatewayDiagnostics({
      gateway: undefined,
      baseOrigin: "http://127.0.0.1:3773",
      egressGuardEnforced: true,
      relay: {
        url: "wss://leaky-relay.example.com",
        hasHostToken: true,
      },
      authorizeEgress: async () => ({ allowed: true }),
      probeHttp: async (req) => {
        if (req.url.endsWith("/remote/")) {
          return { ok: false, status: 404, headers: {}, bodyText: "", rttMs: 1 };
        }
        if (req.url.endsWith("/healthz")) {
          return {
            ok: true,
            status: 200,
            headers: {
              "cache-control": "no-store",
              "content-security-policy": "default-src 'self'",
            },
            bodyText: "ok\n",
            rttMs: 12,
          };
        }
        if (req.url.includes("?probe=1")) {
          return { ok: true, status: 200, headers: {}, bodyText: "ok\n", rttMs: 12 };
        }
        if (req.method === "OPTIONS") {
          return {
            ok: true,
            status: 204,
            headers: { "access-control-allow-origin": "*" },
            bodyText: "",
            rttMs: 12,
          };
        }
        return { ok: false, status: 405, headers: {}, bodyText: "", rttMs: 12 };
      },
    });
    const leakyGo = badPolicyReport.transports.find((t) => t.kind === "go-relay");
    expect(leakyGo).toMatchObject({
      status: "degraded",
      originPolicyCompliant: false,
    });
    expect(badPolicyReport.security.originPolicyCompliant).toBe(false);
  });
});
