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
  it("sanitizes endpoints and validates strict relay WSS/origin policies", () => {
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
    expect(classifyRelayTransportKind("wss://relay.example.com", { "cf-ray": "9abc-SJC" })).toBe(
      "cloudflare-relay",
    );
    expect(classifyRelayTransportKind("wss://relay.example.com", { server: "Caddy" })).toBe(
      "go-relay",
    );
  });

  it("probes LAN direct, Cloudflare relay, Go relay, and Tailscale while verifying E2EE/PoP/kill-switch and emitting zero plaintext secrets", async () => {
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
      if (req.url === "http://127.0.0.1:3773/remote/") {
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
        return { ok: true, status: 200, headers: {}, bodyText: "{}", rttMs: 9.2 };
      }
      return { ok: false, status: 0, headers: {}, bodyText: "", rttMs: 0, error: "Unexpected URL" };
    };

    const report = await runRemoteGatewayDiagnostics({
      gateway,
      baseOrigin: "http://127.0.0.1:3773",
      lanEndpoints: ["http://192.168.1.50:3773/"],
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
      endpoint: "http://192.168.1.50:3773",
      rttMs: 2.4,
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

  it("reports egress-guard denials, non-compliant relays, and unavailable Tailscale honestly", async () => {
    const blockedReport = await runRemoteGatewayDiagnostics({
      gateway: undefined,
      baseOrigin: "http://127.0.0.1:3773",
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
      authorizeEgress: async () => ({ allowed: false, reason: "domain_not_allowlisted" }),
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
