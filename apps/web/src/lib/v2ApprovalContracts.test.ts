import { RuntimeRequestId, type ProviderApprovalOption } from "@cobyte/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  CONTROL_PLANE_ALLOWED_DECISIONS,
  CONTROL_PLANE_APPROVAL_TTL_MS,
  assertValidControlPlaneDecision,
  assertValidProviderRuntimeDecision,
  buildControlPlaneApprovalAction,
  buildControlPlaneApprovalSurfaceSnapshot,
  buildControlPlaneApprovalView,
  buildProviderRuntimeApprovalAction,
  buildProviderRuntimeApprovalView,
  computeControlPlaneApprovalRemainingMs,
  dedupeControlPlaneApprovalsByRequestId,
  isControlPlaneApprovalView,
  isProviderRuntimeApprovalView,
  isValidControlPlaneDecision,
  type V2ApprovalView,
} from "./v2ApprovalContracts";

describe("v2ApprovalContracts", () => {
  it("never exposes acceptForSession on PluginApprovalStore control-plane views and rejects session bypasses", () => {
    const nowMs = 1_700_000_000_000;
    const view = buildControlPlaneApprovalView(
      {
        requestId: "apr_egress_1",
        pluginId: "builtin.egress-guard",
        actionLabel: "Allow outbound domain api.example.com",
        createdAtMs: nowMs,
      },
      nowMs,
    );

    expect(isControlPlaneApprovalView(view)).toBe(true);
    expect(isProviderRuntimeApprovalView(view)).toBe(false);
    expect(view.allowedDecisions).toEqual(["approve", "reject"]);
    expect(CONTROL_PLANE_ALLOWED_DECISIONS).toEqual(["approve", "reject"]);
    expect((view.allowedDecisions as readonly string[]).includes("acceptForSession")).toBe(false);
    expect((view.allowedDecisions as readonly string[]).includes("always-allow")).toBe(false);

    expect(isValidControlPlaneDecision("approve")).toBe(true);
    expect(isValidControlPlaneDecision("reject")).toBe(true);
    expect(isValidControlPlaneDecision("acceptForSession")).toBe(false);
    expect(isValidControlPlaneDecision("always-allow")).toBe(false);
    expect(isValidControlPlaneDecision("acceptAlways")).toBe(false);

    expect(buildControlPlaneApprovalAction("apr_egress_1", "approve")).toEqual({
      source: "plugin-control-plane",
      requestId: "apr_egress_1",
      decision: "approve",
    });
    expect(buildControlPlaneApprovalAction("apr_egress_1", "reject")).toEqual({
      source: "plugin-control-plane",
      requestId: "apr_egress_1",
      decision: "reject",
    });

    for (const forbidden of [
      "acceptForSession",
      "always-allow",
      "acceptAlways",
      "accept",
      "decline",
      "cancel",
      "",
      null,
    ]) {
      expect(() => assertValidControlPlaneDecision(forbidden)).toThrow(
        /only "approve" or "reject"/,
      );
      expect(() => buildControlPlaneApprovalAction("apr_egress_1", forbidden)).toThrow(
        /only "approve" or "reject"/,
      );
    }
  });

  it("computes 10-minute control-plane TTL and expiry accurately across timestamps", () => {
    expect(CONTROL_PLANE_APPROVAL_TTL_MS).toBe(600_000);

    const createdAtMs = 1_700_000_000_000;
    const midpointMs = createdAtMs + 4 * 60_000;
    const expiryMs = createdAtMs + CONTROL_PLANE_APPROVAL_TTL_MS;
    const pastExpiryMs = expiryMs + 30_000;

    const midView = buildControlPlaneApprovalView(
      {
        requestId: "apr_ttl_1",
        pluginId: "local.custom-plugin",
        actionLabel: "Enable unapproved local plugin",
        createdAtMs,
      },
      midpointMs,
    );
    expect(midView.expiresAtMs).toBe(expiryMs);
    expect(midView.remainingMs).toBe(6 * 60_000);
    expect(midView.isExpired).toBe(false);

    const exactExpiryView = buildControlPlaneApprovalView(
      {
        requestId: "apr_ttl_2",
        pluginId: "local.custom-plugin",
        actionLabel: "Enable unapproved local plugin",
        expiresAt: new Date(expiryMs).toISOString(),
      },
      expiryMs,
    );
    expect(exactExpiryView.remainingMs).toBe(0);
    expect(exactExpiryView.isExpired).toBe(true);

    expect(computeControlPlaneApprovalRemainingMs(expiryMs, pastExpiryMs)).toBe(0);
  });

  it("deduplicates and synchronizes active ribbon, background ribbon, and Settings Category 6 by requestId", () => {
    const baseMs = 1_700_000_000_000;
    const activeEnvApprovalFromSocket = buildControlPlaneApprovalView(
      {
        requestId: "apr_shared_1",
        pluginId: "builtin.egress-guard",
        actionLabel: "Relax firewall",
        environmentId: "env_active",
        expiresAtMs: baseMs + 400_000,
      },
      baseMs,
    );
    const activeEnvApprovalFromPoll = buildControlPlaneApprovalView(
      {
        requestId: "apr_shared_1",
        pluginId: "builtin.egress-guard",
        actionLabel: "Relax firewall rule for npm",
        summary: "Adds registry.npmjs.org",
        environmentId: "env_active",
        expiresAtMs: baseMs + 450_000,
      },
      baseMs,
    );
    const backgroundApproval = buildControlPlaneApprovalView(
      {
        requestId: "apr_bg_2",
        pluginId: "official.tunnel",
        actionLabel: "Start external tunnel",
        environmentId: "env_remote",
        expiresAtMs: baseMs + 500_000,
      },
      baseMs,
    );
    const expiredApproval = buildControlPlaneApprovalView(
      {
        requestId: "apr_expired_3",
        pluginId: "builtin.egress-guard",
        actionLabel: "Expired firewall patch",
        environmentId: "env_active",
        expiresAtMs: baseMs - 1_000,
      },
      baseMs,
    );

    const deduped = dedupeControlPlaneApprovalsByRequestId(
      [activeEnvApprovalFromSocket, backgroundApproval, activeEnvApprovalFromPoll, expiredApproval],
      { nowMs: baseMs, excludeExpired: true },
    );

    expect(deduped.map((entry) => entry.requestId)).toEqual(["apr_shared_1", "apr_bg_2"]);
    expect(deduped[0]).toMatchObject({
      requestId: "apr_shared_1",
      actionLabel: "Relax firewall rule for npm",
      summary: "Adds registry.npmjs.org",
      expiresAtMs: baseMs + 450_000,
      remainingMs: 450_000,
      isExpired: false,
      allowedDecisions: ["approve", "reject"],
    });

    const snapshot = buildControlPlaneApprovalSurfaceSnapshot(
      [backgroundApproval, activeEnvApprovalFromSocket, activeEnvApprovalFromPoll, expiredApproval],
      {
        activeEnvironmentId: "env_active",
        nowMs: baseMs,
        excludeExpired: true,
      },
    );

    expect(snapshot.requestIds).toEqual(["apr_bg_2", "apr_shared_1"]);
    expect(snapshot.activeRibbon?.requestId).toBe("apr_shared_1");
    expect(snapshot.backgroundRibbon.map((entry) => entry.requestId)).toEqual(["apr_bg_2"]);
    expect(snapshot.settingsCategory6.map((entry) => entry.requestId)).toEqual([
      "apr_bg_2",
      "apr_shared_1",
    ]);
    // Active + background ribbons partition Settings Category 6 with zero duplicate requestIds.
    const ribbonIds = [
      ...(snapshot.activeRibbon ? [snapshot.activeRibbon.requestId] : []),
      ...snapshot.backgroundRibbon.map((entry) => entry.requestId),
    ];
    expect(new Set(ribbonIds)).toEqual(new Set(snapshot.settingsCategory6.map((e) => e.requestId)));
    expect(ribbonIds).toHaveLength(snapshot.settingsCategory6.length);
  });

  it("gates ProviderApprovalDecision acceptForSession strictly by supportsAcceptForSession", () => {
    const providerOptions: ReadonlyArray<ProviderApprovalOption> = [
      { decision: "accept", label: "Approve" },
      { decision: "acceptForSession", label: "Always allow this session" },
      { decision: "decline", label: "Decline" },
      { decision: "cancel", label: "Cancel" },
    ];

    const restrictedView: V2ApprovalView = buildProviderRuntimeApprovalView({
      requestId: RuntimeRequestId.make("req_no_session"),
      supportsAcceptForSession: false,
      options: providerOptions,
    });

    expect(isProviderRuntimeApprovalView(restrictedView)).toBe(true);
    expect(isControlPlaneApprovalView(restrictedView)).toBe(false);
    expect(restrictedView.allowedDecisions).toEqual(["accept", "decline", "cancel"]);
    expect(restrictedView.options?.map((o) => o.decision)).toEqual(["accept", "decline", "cancel"]);
    expect(() => assertValidProviderRuntimeDecision(restrictedView, "acceptForSession")).toThrow(
      /does not support "acceptForSession"/,
    );
    expect(() => buildProviderRuntimeApprovalAction(restrictedView, "acceptForSession")).toThrow(
      /does not support "acceptForSession"/,
    );
    expect(buildProviderRuntimeApprovalAction(restrictedView, "accept")).toEqual({
      source: "provider-runtime",
      requestId: "req_no_session",
      decision: "accept",
    });

    const sessionCapableView = buildProviderRuntimeApprovalView({
      requestId: RuntimeRequestId.make("req_with_session"),
      supportsAcceptForSession: true,
    });

    expect(sessionCapableView.allowedDecisions).toContain("acceptForSession");
    expect(buildProviderRuntimeApprovalAction(sessionCapableView, "acceptForSession")).toEqual({
      source: "provider-runtime",
      requestId: "req_with_session",
      decision: "acceptForSession",
    });
  });
});
