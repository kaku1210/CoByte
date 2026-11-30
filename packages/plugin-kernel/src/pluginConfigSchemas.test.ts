import { describe, expect, it } from "@effect/vitest";

import { createEgressGuard, DEFAULT_DENIED_DOMAINS, isPrivateOrLoopbackIp } from "./egressGuard.ts";
import {
  assessConfigPatchPrivilege,
  buildEffectiveEgressPolicy,
  computePluginPermissionsFingerprint,
  findPlaintextSecretViolation,
  validatePluginConfig,
} from "./pluginConfigSchemas.ts";

describe("pluginConfigSchemas & egress hardening", () => {
  it("validates normal builtin plugin config updates and rejects out-of-range fields", () => {
    const validOpt = validatePluginConfig("builtin.token-optimizer", {
      cacheGuardActive: false,
      steadyStateTargetPct: 85,
      watchdogWarnAfterSec: 30,
      watchdogCriticalAfterSec: 90,
    });
    expect(validOpt.ok).toBe(true);
    if (validOpt.ok) {
      expect(validOpt.config.cacheGuardActive).toBe(false);
      expect(validOpt.config.steadyStateTargetPct).toBe(85);
      expect(validOpt.config.showStatusBarMetrics).toBe(true);
      expect(validOpt.config.watchdogEnabled).toBe(true);
      expect(validOpt.config.watchdogWarnAfterSec).toBe(30);
      expect(validOpt.config.watchdogCriticalAfterSec).toBe(90);
    }

    const badOpt = validatePluginConfig("builtin.token-optimizer", {
      steadyStateTargetPct: 120,
    });
    expect(badOpt.ok).toBe(false);

    const badWatchdogOrder = validatePluginConfig("builtin.token-optimizer", {
      watchdogWarnAfterSec: 120,
      watchdogCriticalAfterSec: 60,
    });
    expect(badWatchdogOrder.ok).toBe(false);

    const badNapcat = validatePluginConfig("community.napcat-qq", {
      rateLimitPerMin: 0,
    });
    expect(badNapcat.ok).toBe(false);

    const unknownField = validatePluginConfig("builtin.bots-core", {
      unknownSetting: true,
    });
    expect(unknownField.ok).toBe(false);
  });

  it("blocks plaintext secret keys (including camelCase), Telegram tokens, and inline values in *SecretRef without echoing secrets", () => {
    const rawSecret = "sk-supersecretkey1234567890";
    const tgToken = "123456789:AAH_abcdefghijklmnopqrstuvwxyz1234";

    for (const badPayload of [
      { apiKey: "my-plain-secret" },
      { clientSecret: "plain-qq-secret-value" },
      { appSecret: "plain-feishu-secret" },
      { corpSecret: "plain-wecom-secret" },
      { botToken: tgToken },
      { verificationToken: "plain-verify-token" },
      { encodingAesKey: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG" },
      { clientSecretRef: "raw-plaintext-secret-stuffed-in-ref" },
    ]) {
      const violation = findPlaintextSecretViolation(badPayload);
      expect(violation).toBeDefined();
      expect(violation).not.toContain("plain-");
      expect(violation).not.toContain(tgToken);
    }

    const valueViolation = validatePluginConfig("local.custom", { note: rawSecret });
    expect(valueViolation.ok).toBe(false);
    if (!valueViolation.ok) {
      expect(valueViolation.message).not.toContain(rawSecret);
    }

    const tgValueViolation = validatePluginConfig("local.custom", { note: tgToken });
    expect(tgValueViolation.ok).toBe(false);
    if (!tgValueViolation.ok) {
      expect(tgValueViolation.message).not.toContain(tgToken);
    }

    const safeRef = validatePluginConfig("local.custom", {
      apiKey: "secret-ref:0123456789abcdef0123456789abcdef",
      clientSecretRef: "cobyte.qq_official.client_secret",
      tokenBudget: 8000,
    });
    expect(safeRef.ok).toBe(true);
  });

  it("preserves DEFAULT_DENIED_DOMAINS baseline even when deniedDomains is partially supplied", () => {
    const effective = buildEffectiveEgressPolicy({
      mode: "strict",
      allowedHosts: ["api.openai.com"],
      deniedDomains: ["evil.example.com"],
    });
    for (const domain of DEFAULT_DENIED_DOMAINS) {
      expect(effective.deniedDomains).toContain(domain);
    }
    expect(effective.deniedDomains).toContain("evil.example.com");
  });

  it("blocks hex IPv4-mapped IPv6 loopback/private SSRF literals and fixes wss default port & invalid-url redaction", () => {
    expect(isPrivateOrLoopbackIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackIp("::ffff:7f00:1")).toBe(true);
    expect(isPrivateOrLoopbackIp("::ffff:0a00:0001")).toBe(true);
    expect(isPrivateOrLoopbackIp("::ffff:c0a8:0101")).toBe(true);
    expect(isPrivateOrLoopbackIp("64:ff9b::1")).toBe(true);
    expect(isPrivateOrLoopbackIp("93.184.216.34")).toBe(false);

    const guard = createEgressGuard({
      policy: {
        mode: "strict",
        allowedHosts: ["api.sgroup.qq.com"],
        allowLoopbackHosts: ["127.0.0.1"],
        deniedDomains: [...DEFAULT_DENIED_DOMAINS],
        allowUdp: false,
      },
    });
    const wssVerdict = guard.evaluateRequest({
      pluginId: "builtin.channel-qq-official",
      url: "wss://api.sgroup.qq.com/websocket",
      method: "WS",
    });
    expect(wssVerdict.allowed).toBe(true);
    expect(wssVerdict.port).toBe(443);

    const invalidSecretUrl = "not-a-url?corpsecret=SUPER_SECRET_LEAK";
    const invalidVerdict = guard.evaluateRequest({
      pluginId: "builtin.channel-wecom",
      url: invalidSecretUrl,
    });
    expect(invalidVerdict.allowed).toBe(false);
    expect(JSON.stringify(guard.getEvents())).not.toContain("SUPER_SECRET_LEAK");
  });

  it("classifies firewall relaxations and ANY bot channel config change as high risk (fail-closed)", () => {
    const modeRelax = assessConfigPatchPrivilege({
      pluginId: "builtin.egress-guard",
      prevConfig: { mode: "strict", allowedHosts: ["api.openai.com"] },
      nextConfig: { mode: "audit-only", allowedHosts: ["api.openai.com"] },
    });
    expect(modeRelax.requiresApproval).toBe(true);
    expect(modeRelax.riskLevel).toBe("high");

    const hostExpand = assessConfigPatchPrivilege({
      pluginId: "builtin.egress-guard",
      prevConfig: { mode: "strict", allowedHosts: ["api.openai.com"] },
      nextConfig: { mode: "strict", allowedHosts: ["api.openai.com", "api.example.com"] },
    });
    expect(hostExpand.requiresApproval).toBe(true);

    // All 6 bot channel plugins are fail-closed on ANY config change via MCP (including autoConnect, sandbox, rateLimitPerMin).
    const napcatRate = assessConfigPatchPrivilege({
      pluginId: "community.napcat-qq",
      prevConfig: { rateLimitPerMin: 50, allowedHosts: ["127.0.0.1", "localhost"] },
      nextConfig: { rateLimitPerMin: 80, allowedHosts: ["127.0.0.1", "localhost"] },
    });
    expect(napcatRate.requiresApproval).toBe(true);

    const qqAutoConnect = assessConfigPatchPrivilege({
      pluginId: "builtin.channel-qq-official",
      prevConfig: { autoConnect: false, sandbox: false },
      nextConfig: { autoConnect: true, sandbox: false },
    });
    expect(qqAutoConnect.requiresApproval).toBe(true);

    const qqNoop = assessConfigPatchPrivilege({
      pluginId: "builtin.channel-qq-official",
      prevConfig: { autoConnect: true, sandbox: false },
      nextConfig: { autoConnect: true, sandbox: false },
    });
    expect(qqNoop.requiresApproval).toBe(false);

    const botsDisableSoul = assessConfigPatchPrivilege({
      pluginId: "builtin.bots-core",
      prevConfig: { soulPrefixGuard: true },
      nextConfig: { soulPrefixGuard: false },
    });
    expect(botsDisableSoul.requiresApproval).toBe(true);
  });

  it("validates all 5 official bot channel configs and pins Telegram/WeCom hosts", () => {
    const qqOk = validatePluginConfig("builtin.channel-qq-official", {
      appId: "1906342119",
      allowedUserIds: ["OPENID_USER_01"],
      allowedGroupIds: ["OPENID_GROUP_01"],
    });
    expect(qqOk.ok).toBe(true);
    expect(validatePluginConfig("builtin.channel-qq-official", { appId: "not-numeric" }).ok).toBe(
      false,
    );
    expect(
      validatePluginConfig("builtin.channel-qq-official", {
        clientSecretRef: "cobyte.other.secret",
      }).ok,
    ).toBe(false);

    const feishuOk = validatePluginConfig("builtin.channel-feishu", {
      domain: "lark",
      appId: "cli_a1b2c3d4",
      allowedUserIds: ["ou_123456"],
      allowedGroupIds: ["oc_987654"],
    });
    expect(feishuOk.ok).toBe(true);

    const dingOk = validatePluginConfig("builtin.channel-dingtalk", {
      clientId: "ding_app_key_123",
      allowedUserIds: ["$:LWCP_v1:$abc=", "staff123"],
      allowedGroupIds: ["cidAsXSBLnA=="],
    });
    expect(dingOk.ok).toBe(true);

    const tgOk = validatePluginConfig("builtin.channel-telegram", {
      pollingIntervalSec: 3,
      allowedUserIds: ["123456789"],
      allowedGroupIds: ["-1001234567890"],
    });
    expect(tgOk.ok).toBe(true);
    expect(
      validatePluginConfig("builtin.channel-telegram", {
        apiBaseUrl: "https://evil.example",
      }).ok,
    ).toBe(false);

    const wecomOk = validatePluginConfig("builtin.channel-wecom", {
      corpId: "ww1234567890",
      agentId: "1000002",
      allowedUserIds: ["zhangsan"],
    });
    expect(wecomOk.ok).toBe(true);
    expect(
      validatePluginConfig("builtin.channel-wecom", {
        apiBaseUrl: "https://evil.example",
      }).ok,
    ).toBe(false);
  });

  it("validates NapCatQQ loopback URLs, namespace secretRefs, webhook routes, and legacy defaults", () => {
    const legacyMerged = validatePluginConfig("community.napcat-qq", {
      rateLimitPerMin: 60,
    });
    expect(legacyMerged.ok).toBe(true);
    if (legacyMerged.ok) {
      expect(legacyMerged.config.oneBotBaseUrl).toBe("http://127.0.0.1:3000");
      expect(legacyMerged.config.webhookAuthMode).toBe("onebot-hmac");
      expect(legacyMerged.config.tokenSecretRef).toBe("cobyte.napcat.webhook_token");
      expect(legacyMerged.config.allowedUserIds).toEqual([]);
      expect(legacyMerged.config.allowedHosts).toContain("::1");
    }

    const ipv6Valid = validatePluginConfig("community.napcat-qq", {
      oneBotBaseUrl: "http://[::1]:3000/",
      allowedUserIds: ["10001"],
      allowedGroupIds: ["90001"],
    });
    expect(ipv6Valid.ok).toBe(true);
    if (ipv6Valid.ok) {
      expect(ipv6Valid.config.oneBotBaseUrl).toBe("http://[::1]:3000");
    }

    expect(
      validatePluginConfig("community.napcat-qq", {
        oneBotBaseUrl: "https://evil.example/onebot",
      }).ok,
    ).toBe(false);
    expect(
      validatePluginConfig("community.napcat-qq", {
        oneBotBaseUrl: "http://user:pass@127.0.0.1:3000",
      }).ok,
    ).toBe(false);
    expect(
      validatePluginConfig("community.napcat-qq", {
        tokenSecretRef: "cobyte.other.token",
      }).ok,
    ).toBe(false);
    expect(
      validatePluginConfig("community.napcat-qq", {
        tokenSecretRef: "cobyte.napcat.prod.token",
      }).ok,
    ).toBe(false);
    expect(
      validatePluginConfig("community.napcat-qq", {
        webhookRoute: "/api/plugins/other/event",
      }).ok,
    ).toBe(false);
    expect(
      validatePluginConfig("community.napcat-qq", {
        webhookRoute: "/api/plugins/community.napcat-qq/health",
      }).ok,
    ).toBe(false);
    expect(
      validatePluginConfig("community.napcat-qq", {
        allowedUserIds: ["not-a-qq-id"],
      }).ok,
    ).toBe(false);
  });

  it("produces deterministic permission fingerprints that change on permission escalation", () => {
    const fp1 = computePluginPermissionsFingerprint({
      id: "local.demo",
      name: "Demo",
      version: "0.1.0",
      apiVersion: "0.1",
      execution: "trusted-worker",
      trust: "local-dev",
      permissions: { networkHosts: ["127.0.0.1"], storage: "kv" },
    });
    const fp2 = computePluginPermissionsFingerprint({
      id: "local.demo",
      name: "Demo Renamed",
      version: "0.1.1",
      apiVersion: "0.1",
      execution: "trusted-worker",
      trust: "local-dev",
      permissions: { networkHosts: ["127.0.0.1"], storage: "kv" },
    });
    const fp3 = computePluginPermissionsFingerprint({
      id: "local.demo",
      name: "Demo",
      version: "0.1.1",
      apiVersion: "0.1",
      execution: "trusted-worker",
      trust: "local-dev",
      permissions: { networkHosts: ["127.0.0.1", "api.example.com"], storage: "kv" },
    });
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });
});
