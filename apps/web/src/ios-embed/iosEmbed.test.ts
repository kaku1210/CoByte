import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { CobyteIosBridge, DEFAULT_BRIDGE_TIMEOUT_MS, type BridgeTransport } from "./bridge";
import { extractSnippetFromLines, parseUnifiedDiff, toggleLineSelection } from "./diffParser";
import { getWorkbenchTabTitle, resolveIosEmbedLocale, tr } from "./i18n";
import {
  detectQuickLookFile,
  formatCitationMention,
  type InboundBridgeMessage,
  type IosEmbedBootstrapEnv,
  type OutboundBridgeMessage,
} from "./protocol";
import { buildSandboxedHtml } from "./surfaces/HtmlArtifactSurface";

function createMockTransport() {
  const sent: OutboundBridgeMessage[] = [];
  const transport: BridgeTransport = {
    postMessage(payload) {
      sent.push(payload);
    },
  };
  return { sent, transport };
}

describe("CobyteIosBridge", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("emits bridge.ready and correlates gateway.op requests with bridge.reply responses", async () => {
    const { sent, transport } = createMockTransport();
    const bridge = new CobyteIosBridge({ transport });

    expect(bridge.notifyReady()).toBe(true);
    expect(sent[0]).toEqual({ type: "bridge.ready" });

    const pending = bridge.gatewayOp<{ readonly branch: string }>("git.ops", {
      projectId: "proj-1",
      action: "status",
    });

    expect(bridge.getPendingCount()).toBe(1);
    const reqMsg = sent[1];
    expect(reqMsg?.type).toBe("gateway.op");
    if (!reqMsg || reqMsg.type !== "gateway.op") {
      throw new Error("Expected gateway.op message");
    }
    expect(reqMsg.op).toBe("git.ops");
    expect(reqMsg.params).toEqual({ projectId: "proj-1", action: "status" });

    bridge.receive({
      type: "bridge.reply",
      requestId: reqMsg.requestId,
      ok: true,
      result: { branch: "feat/ios-cockpit" },
    });

    await expect(pending).resolves.toEqual({ branch: "feat/ios-cockpit" });
    expect(bridge.getPendingCount()).toBe(0);
  });

  it("rejects gateway.op when Swift returns an error reply", async () => {
    const { sent, transport } = createMockTransport();
    const bridge = new CobyteIosBridge({ transport });

    const pending = bridge.rpcCall("server.getSettings");
    const reqMsg = sent[0];
    if (!reqMsg || reqMsg.type !== "gateway.op") {
      throw new Error("Expected gateway.op");
    }

    bridge.receive({
      type: "bridge.reply",
      requestId: reqMsg.requestId,
      ok: false,
      error: "Full control access required.",
    });

    await expect(pending).rejects.toThrow("Full control access required.");
    expect(bridge.getPendingCount()).toBe(0);
  });

  it("cleans up pending gateway.op requests after the 25s timeout", async () => {
    vi.useFakeTimers();
    const { transport } = createMockTransport();
    const bridge = new CobyteIosBridge({ transport, initialContext: { locale: "en" } });

    const pending = bridge.gatewayOp("fs.ops", { action: "list", projectId: "proj-1" });
    const caught = pending.catch((err: unknown) => err);
    expect(bridge.getPendingCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(DEFAULT_BRIDGE_TIMEOUT_MS);

    const err = await caught;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("timed out");
    expect(bridge.getPendingCount()).toBe(0);
  });

  it("updates workbench context via window.__COBYTE_IOS_RECEIVE__ and emits outbound workbench actions", () => {
    const { sent, transport } = createMockTransport();
    const bridge = new CobyteIosBridge({ transport, initialContext: { locale: "en" } });
    const fakeWindow: { __COBYTE_IOS_RECEIVE__?: (msg: InboundBridgeMessage) => void } = {};
    const detach = bridge.attachToWindow(fakeWindow);
    let changeCount = 0;
    const unsubscribe = bridge.subscribe(() => {
      changeCount += 1;
    });

    fakeWindow.__COBYTE_IOS_RECEIVE__?.({
      type: "context.update",
      activeTab: "files",
      detentLevel: "large",
      projectId: "proj-42",
      projectTitle: "CoByte",
      worktreePath: "/repo/wt",
      branch: "develop",
      threadId: "thread-9",
      initialFilePath: "README.md",
      connectionLabel: "LAN Direct",
      isOnline: true,
    });

    expect(changeCount).toBe(1);
    expect(bridge.getContext()).toEqual({
      activeTab: "files",
      detentLevel: "large",
      projectId: "proj-42",
      projectTitle: "CoByte",
      worktreePath: "/repo/wt",
      branch: "develop",
      threadId: "thread-9",
      initialFilePath: "README.md",
      initialHtmlPayload: undefined,
      connectionLabel: "LAN Direct",
      isOnline: true,
      locale: "en",
    });

    fakeWindow.__COBYTE_IOS_RECEIVE__?.({
      type: "context.update",
      detentLevel: "peek",
      isOnline: false,
    });

    expect(bridge.getContext().activeTab).toBe("files");
    expect(bridge.getContext().detentLevel).toBe("peek");
    expect(bridge.getContext().isOnline).toBe(false);

    bridge.cite({ filePath: "src/app.ts", startLine: 10, endLine: 25, snippet: "const x = 1;" });
    bridge.quickLook({
      projectId: "proj-42",
      filePath: "docs/spec.pdf",
      fileName: "spec.pdf",
      mimeType: "application/pdf",
    });
    bridge.setDetent("half");
    bridge.close();

    expect(sent).toEqual([
      {
        type: "workbench.cite",
        filePath: "src/app.ts",
        startLine: 10,
        endLine: 25,
        snippet: "const x = 1;",
      },
      {
        type: "workbench.quickLook",
        projectId: "proj-42",
        filePath: "docs/spec.pdf",
        fileName: "spec.pdf",
        mimeType: "application/pdf",
      },
      { type: "workbench.setDetent", detentLevel: "half" },
      { type: "workbench.close" },
    ]);

    unsubscribe();
    detach();
    expect(fakeWindow.__COBYTE_IOS_RECEIVE__).toBeUndefined();
  });
});

describe("parseUnifiedDiff and @cite helpers", () => {
  it("parses unified diff hunks, tracks line numbers, and formats line-range citations", () => {
    const sample = [
      "diff --git a/src/sample.ts b/src/sample.ts",
      "index 1111111..2222222 100644",
      "--- a/src/sample.ts",
      "+++ b/src/sample.ts",
      "@@ -10,3 +10,4 @@ export function run() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = a + b;",
      " return c;",
    ].join("\n");

    const parsed = parseUnifiedDiff(sample);
    expect(parsed).toHaveLength(1);
    const file = parsed[0]!;
    expect(file.path).toBe("src/sample.ts");
    expect(file.additions).toBe(2);
    expect(file.deletions).toBe(1);
    expect(file.hunks).toHaveLength(1);

    const lines = file.hunks[0]!.lines;
    expect(lines.map((line) => [line.kind, line.oldLine, line.newLine])).toEqual([
      ["context", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["add", null, 12],
      ["context", 12, 13],
    ]);

    let range = toggleLineSelection(null, 11);
    expect(range).toEqual({ startLine: 11, endLine: 11 });
    range = toggleLineSelection(range, 13);
    expect(range).toEqual({ startLine: 11, endLine: 13 });

    expect(formatCitationMention(file.path, range!.startLine, range!.endLine)).toBe(
      "@src/sample.ts:L11-L13",
    );
    expect(formatCitationMention(file.path, 11)).toBe("@src/sample.ts:L11");
    expect(formatCitationMention(file.path)).toBe("@src/sample.ts");

    const snippet = extractSnippetFromLines(
      lines.map((line) => ({ lineNumber: line.newLine, content: line.content })),
      range!,
    );
    expect(snippet).toBe("const b = 3;\nconst c = a + b;\nreturn c;");
  });
});

describe("detectQuickLookFile", () => {
  it("routes heavy Office, PDF, archive, and media files to native Quick Look while keeping source code inline", () => {
    expect(detectQuickLookFile("docs/architecture.pdf")).toMatchObject({
      shouldUseQuickLook: true,
      category: "document",
      mimeType: "application/pdf",
      fileName: "architecture.pdf",
    });
    expect(detectQuickLookFile("reports/Q4.xlsx")).toMatchObject({
      shouldUseQuickLook: true,
      category: "spreadsheet",
    });
    expect(detectQuickLookFile("slides/demo.pptx")).toMatchObject({
      shouldUseQuickLook: true,
      category: "presentation",
    });
    expect(detectQuickLookFile("spec/contract.docx")).toMatchObject({
      shouldUseQuickLook: true,
      category: "document",
    });
    expect(detectQuickLookFile("assets/bundle.zip")).toMatchObject({
      shouldUseQuickLook: true,
      category: "archive",
    });
    expect(detectQuickLookFile("media/preview.png")).toMatchObject({
      shouldUseQuickLook: true,
      category: "media",
      mimeType: "image/png",
    });
    expect(detectQuickLookFile("apps/web/src/ios-embed/App.tsx")).toMatchObject({
      shouldUseQuickLook: false,
      fileName: "App.tsx",
    });
  });
});

describe("buildSandboxedHtml", () => {
  const expectedCsp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;" />`;

  it("injects CSP and non-configurable window.webkit neutralization before untrusted fragment scripts", () => {
    const untrusted = `<div>Chart</div><script>window.webkit.messageHandlers.cobyteBridge.postMessage({type:"gateway.op"})</script>`;
    const srcDoc = buildSandboxedHtml(untrusted, "nonce-1");

    expect(srcDoc).toContain(expectedCsp);
    expect(srcDoc).toContain("delete window.webkit;");
    expect(srcDoc).toContain(
      'Object.defineProperty(window,"webkit",{value:undefined,writable:false,configurable:false})',
    );
    expect(srcDoc.indexOf(expectedCsp)).toBeLessThan(srcDoc.indexOf("cobyteBridge"));
    expect(srcDoc.indexOf("delete window.webkit;")).toBeLessThan(srcDoc.indexOf("cobyteBridge"));
    expect(srcDoc).toContain('"nonce-1"');
  });

  it("hardens full HTML documents with and without a <head> tag before any untrusted script runs", () => {
    const withHead = `<!doctype html><html><head><script>window.webkit.messageHandlers.cobyteBridge.postMessage({})</script></head><body><p>Hi</p></body></html>`;
    const hardenedWithHead = buildSandboxedHtml(withHead, "nonce-2");

    expect(hardenedWithHead).toContain(expectedCsp);
    expect(hardenedWithHead.indexOf(expectedCsp)).toBeLessThan(
      hardenedWithHead.indexOf("cobyteBridge"),
    );
    expect(hardenedWithHead.indexOf("delete window.webkit;")).toBeLessThan(
      hardenedWithHead.indexOf("cobyteBridge"),
    );

    const withoutHead = `<!doctype html><html><body><script>window.webkit.messageHandlers.cobyteBridge.postMessage({})</script></body></html>`;
    const hardenedWithoutHead = buildSandboxedHtml(withoutHead, "nonce-3");

    expect(hardenedWithoutHead).toContain(expectedCsp);
    expect(hardenedWithoutHead.indexOf(expectedCsp)).toBeLessThan(
      hardenedWithoutHead.indexOf("cobyteBridge"),
    );
    expect(hardenedWithoutHead.indexOf("delete window.webkit;")).toBeLessThan(
      hardenedWithoutHead.indexOf("cobyteBridge"),
    );
  });

  it("places CSP and window.webkit freeze in a deterministic byte-0 host <head> before adversarial payloads", () => {
    const webkitFreeze =
      'Object.defineProperty(window,"webkit",{value:undefined,writable:false,configurable:false})';
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: string;
      readonly expectedSuffix: string;
      readonly firstUntrustedToken: string;
    }> = [
      {
        name: "comment-decoy <head> before malicious script",
        input: `<!-- <head> --><script>window.__leak = window.webkit;</script><head></head><body>Hi</body>`,
        expectedSuffix: `<!-- <head> --><script>window.__leak = window.webkit;</script><head></head><body>Hi</body>`,
        firstUntrustedToken: "<!-- <head> -->",
      },
      {
        name: "script string literal containing <html><head>",
        input: `<script>const trap = "<html><head>";</script><div>Fragment</div>`,
        expectedSuffix: `<script>const trap = "<html><head>";</script><div>Fragment</div>`,
        firstUntrustedToken: `<script>const trap = "<html><head>";</script>`,
      },
      {
        name: "full HTML5 document with uppercase DOCTYPE",
        input: `<!DOCTYPE html><html><head><title>Doc</title></head><body>Hello</body></html>`,
        expectedSuffix: `<html><head><title>Doc</title></head><body>Hello</body></html>`,
        firstUntrustedToken: `<html><head><title>Doc</title></head>`,
      },
      {
        name: "BOM + doctype + script containing </body></head>",
        input: `\uFEFF  <!doctype html><script>const end = "</body></head>";</script><body>Payload</body>`,
        expectedSuffix: `<script>const end = "</body></head>";</script><body>Payload</body>`,
        firstUntrustedToken: `<script>const end = "</body></head>";</script>`,
      },
    ];

    for (const testCase of cases) {
      const srcDoc = buildSandboxedHtml(testCase.input, "adv-nonce");
      expect(
        srcDoc.startsWith('<!doctype html><html data-cobyte-theme="dark"><head>'),
        testCase.name,
      ).toBe(true);

      const hostHeadEnd = srcDoc.indexOf("</head>");
      expect(hostHeadEnd, testCase.name).toBeGreaterThan(0);

      const hostHead = srcDoc.slice(0, hostHeadEnd);
      expect(hostHead, testCase.name).toContain(expectedCsp);
      expect(hostHead, testCase.name).toContain("delete window.webkit;");
      expect(hostHead, testCase.name).toContain(webkitFreeze);
      expect(hostHead, testCase.name).toContain('"adv-nonce"');

      const afterHostHead = srcDoc.slice(hostHeadEnd + "</head>".length);
      expect(afterHostHead, testCase.name).toBe(testCase.expectedSuffix);

      const untrustedStart = srcDoc.indexOf(testCase.firstUntrustedToken);
      expect(untrustedStart, testCase.name).toBe(hostHeadEnd + "</head>".length);
      expect(srcDoc.indexOf(expectedCsp), testCase.name).toBeLessThan(untrustedStart);
      expect(srcDoc.indexOf(webkitFreeze), testCase.name).toBeLessThan(untrustedStart);
    }

    // Author `<html class="report" lang="zh">` attributes must not be shadowed by a host `class` attribute on `<html>`.
    const authorDoc = buildSandboxedHtml(
      `<!doctype html><html class="report" lang="zh"><head><style>html.report{color:cyan}</style></head><body>Summary</body></html>`,
      "class-nonce",
    );
    const openingHtmlTag = /^<!doctype html>(<html\b[^>]*>)/iu.exec(authorDoc)?.[1] ?? "";
    expect(openingHtmlTag).not.toMatch(/\bclass\s*=/iu);
    expect(authorDoc).toContain('<html class="report" lang="zh">');
    expect(authorDoc).toContain('classList.add("dark")');
  });
});

describe("ios-embed i18n and live locale sync", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves explicit locales and navigator fallback deterministically", () => {
    vi.stubGlobal("navigator", { language: "en-US", languages: ["en-US"] });
    expect(resolveIosEmbedLocale("zh")).toBe("zh-Hans");
    expect(resolveIosEmbedLocale("ZH-CN")).toBe("zh-Hans");
    expect(resolveIosEmbedLocale("zh-Hans-CN")).toBe("zh-Hans");
    expect(resolveIosEmbedLocale("en")).toBe("en");
    expect(resolveIosEmbedLocale("EN-GB")).toBe("en");
    expect(resolveIosEmbedLocale(undefined)).toBe("en");

    vi.stubGlobal("navigator", { language: "fr-FR", languages: ["fr-FR", "zh-TW"] });
    expect(resolveIosEmbedLocale(null)).toBe("zh-Hans");
    expect(resolveIosEmbedLocale("ja-JP")).toBe("zh-Hans");

    vi.stubGlobal("navigator", { language: "zh-CN", languages: [] });
    expect(resolveIosEmbedLocale()).toBe("zh-Hans");

    vi.stubGlobal("navigator", { language: "de-DE", languages: ["de-DE"] });
    expect(resolveIosEmbedLocale()).toBe("en");

    vi.stubGlobal("navigator", undefined);
    expect(resolveIosEmbedLocale()).toBe("en");

    expect(tr("en", "Connected", "已连接")).toBe("Connected");
    expect(tr("zh-Hans", "Connected", "已连接")).toBe("已连接");
    expect(getWorkbenchTabTitle("gitDiff", "en")).toBe("Git & Diff");
    expect(getWorkbenchTabTitle("gitDiff", "zh-Hans")).toBe("Git 与差异");
    expect(getWorkbenchTabTitle("serverSettings", "zh-Hans")).toBe("服务端设置");
  });

  it("reads initial locale from window.__COBYTE_IOS_ENV__ and renders English default then switches live to zh-Hans on context.update", () => {
    vi.stubGlobal("navigator", { language: "en-US", languages: ["en-US"] });

    const { transport } = createMockTransport();
    const bridge = new CobyteIosBridge({ transport });
    const fakeWindow: {
      __COBYTE_IOS_ENV__?: IosEmbedBootstrapEnv;
      __COBYTE_IOS_RECEIVE__?: (msg: InboundBridgeMessage) => void;
    } = {
      __COBYTE_IOS_ENV__: { platform: "ios-native-cockpit", version: "1.0", locale: "en-US" },
    };
    const detach = bridge.attachToWindow(fakeWindow);
    let updates = 0;
    const unsubscribe = bridge.subscribe(() => {
      updates += 1;
    });

    // English default rendering
    expect(bridge.locale).toBe("en");
    const enGitHtml = renderToStaticMarkup(createElement(App, { bridge }));
    expect(enGitHtml).toContain("Git &amp; Diff");
    expect(enGitHtml).toContain("Connected");
    expect(enGitHtml).toContain("No active project");
    expect(enGitHtml).toContain('aria-label="Close workbench"');

    // Live switch to zh-Hans via context.update without reloading
    fakeWindow.__COBYTE_IOS_RECEIVE__?.({
      type: "context.update",
      locale: "zh-Hans",
    });

    expect(updates).toBe(1);
    expect(bridge.locale).toBe("zh-Hans");
    expect(bridge.getContext().locale).toBe("zh-Hans");

    const zhGitHtml = renderToStaticMarkup(createElement(App, { bridge }));
    expect(zhGitHtml).toContain("Git 与差异");
    expect(zhGitHtml).toContain("已连接");
    expect(zhGitHtml).toContain("暂无活动项目");
    expect(zhGitHtml).toContain('aria-label="关闭工作台"');

    // Verify other surfaces & peek strip reflect live zh-Hans locale immediately
    fakeWindow.__COBYTE_IOS_RECEIVE__?.({
      type: "context.update",
      activeTab: "serverSettings",
    });
    const zhSettingsHtml = renderToStaticMarkup(createElement(App, { bridge }));
    expect(zhSettingsHtml).toContain("服务端设置");
    expect(zhSettingsHtml).toContain("主机配置");
    expect(zhSettingsHtml).toContain("模型提供方与自定义端点");

    fakeWindow.__COBYTE_IOS_RECEIVE__?.({
      type: "context.update",
      activeTab: "controlCenter",
      detentLevel: "peek",
    });
    const zhPeekHtml = renderToStaticMarkup(createElement(App, { bridge }));
    expect(zhPeekHtml).toContain("控制中心");
    expect(zhPeekHtml).toContain("展开");
    expect(zhPeekHtml).toContain("0 个插件运行中");

    // Verify bootstrap env zh-CN initializes directly to zh-Hans
    const zhBridge = new CobyteIosBridge({ transport });
    const zhWindow: {
      __COBYTE_IOS_ENV__?: IosEmbedBootstrapEnv;
      __COBYTE_IOS_RECEIVE__?: (msg: InboundBridgeMessage) => void;
    } = {
      __COBYTE_IOS_ENV__: { platform: "ios-native-cockpit", locale: "zh-CN" },
    };
    const detachZh = zhBridge.attachToWindow(zhWindow);
    expect(zhBridge.locale).toBe("zh-Hans");
    detachZh();

    unsubscribe();
    detach();
  });
});
