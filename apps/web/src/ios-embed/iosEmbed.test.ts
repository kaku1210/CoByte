import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

interface HookSlotState {
  value: unknown;
  setState: (next: unknown) => void;
}

interface EffectSlotState {
  deps: ReadonlyArray<unknown> | undefined;
  cleanup: (() => void) | void;
}

interface ExternalStoreSlotState {
  unsubscribe: (() => void) | null;
}

interface MountedComponentInstance {
  type: unknown;
  hookIndex: number;
  hooks: Array<HookSlotState | EffectSlotState | ExternalStoreSlotState>;
  pendingEffects: Array<() => void>;
}

const harness = vi.hoisted(() => ({
  active: false,
  currentInstance: null as MountedComponentInstance | null,
  onStateChange: null as (() => void) | null,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (!harness.active || !harness.currentInstance) {
        return actual.useState(initial);
      }
      const inst = harness.currentInstance;
      const idx = inst.hookIndex++;
      if (idx === inst.hooks.length) {
        const value = typeof initial === "function" ? (initial as () => unknown)() : initial;
        const slot: HookSlotState = {
          value,
          setState: (next: unknown) => {
            const resolved =
              typeof next === "function" ? (next as (prev: unknown) => unknown)(slot.value) : next;
            if (!Object.is(slot.value, resolved)) {
              slot.value = resolved;
              harness.onStateChange?.();
            }
          },
        };
        inst.hooks.push(slot);
      }
      const slot = inst.hooks[idx] as HookSlotState;
      return [slot.value, slot.setState] as const;
    },
    useEffect: (effect: () => void | (() => void), deps?: ReadonlyArray<unknown>) => {
      if (!harness.active || !harness.currentInstance) {
        return actual.useEffect(effect, deps);
      }
      const inst = harness.currentInstance;
      const idx = inst.hookIndex++;
      if (idx === inst.hooks.length) {
        const slot: EffectSlotState = { deps, cleanup: undefined };
        inst.hooks.push(slot);
        inst.pendingEffects.push(() => {
          slot.cleanup = effect();
        });
        return;
      }
      const slot = inst.hooks[idx] as EffectSlotState;
      const changed =
        deps === undefined ||
        slot.deps === undefined ||
        deps.length !== slot.deps.length ||
        deps.some((dep, i) => !Object.is(dep, slot.deps?.[i]));
      if (changed) {
        slot.deps = deps;
        inst.pendingEffects.push(() => {
          if (typeof slot.cleanup === "function") slot.cleanup();
          slot.cleanup = effect();
        });
      }
    },
    useSyncExternalStore: <T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) => {
      if (!harness.active || !harness.currentInstance) {
        return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      }
      const inst = harness.currentInstance;
      const idx = inst.hookIndex++;
      if (idx === inst.hooks.length) {
        const slot: ExternalStoreSlotState = { unsubscribe: null };
        inst.hooks.push(slot);
        slot.unsubscribe = subscribe(() => {
          harness.onStateChange?.();
        });
      }
      return getSnapshot();
    },
  };
});

import { App } from "./App";
import { CobyteIosBridge, DEFAULT_BRIDGE_TIMEOUT_MS, type BridgeTransport } from "./bridge";
import { extractSnippetFromLines, parseUnifiedDiff, toggleLineSelection } from "./diffParser";
import {
  getWorkbenchTabTitle,
  l10nError,
  l10nErrorNotice,
  l10nText,
  resolveEmbedText,
  resolveIosEmbedLocale,
  tr,
} from "./i18n";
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

  it("re-localizes already-visible validation errors and notices live across en -> zh-Hans -> en while preserving tab, selection, and unsaved input", async () => {
    // 1) Helper contracts
    expect(resolveEmbedText("en", null)).toBeNull();
    expect(resolveEmbedText("zh-Hans", undefined)).toBeNull();
    expect(resolveEmbedText("en", "raw")).toBe("raw");
    const sampleNotice = l10nText("Saved settings.", "已保存设置。");
    expect(resolveEmbedText("en", sampleNotice)).toBe("Saved settings.");
    expect(resolveEmbedText("zh-Hans", sampleNotice)).toBe("已保存设置。");
    const prefixedErr = l10nErrorNotice(
      "Request failed",
      "请求失败",
      new Error("Full control access required."),
    );
    expect(resolveEmbedText("en", prefixedErr)).toBe(
      "Request failed: Full control access required.",
    );
    expect(resolveEmbedText("zh-Hans", prefixedErr)).toBe("请求失败：需要完全控制权限。");
    expect(resolveEmbedText("zh-Hans", l10nError(new Error("Bridge disposed.")))).toBe(
      "桥接已释放。",
    );

    // 2) Stateful live mount of App with real bridge subscription & component useState preservation
    function mountStateful(renderRoot: () => ReactElement) {
      const instances = new Map<string, MountedComponentInstance>();
      let tree: ReactNode = null;
      let renderScheduled = false;

      const expandNode = (node: ReactNode, path: string, seenPaths: Set<string>): ReactNode => {
        if (node === null || node === undefined || typeof node === "boolean") return node;
        if (typeof node === "string" || typeof node === "number") return node;
        if (Array.isArray(node)) {
          return node.map((child, idx) => expandNode(child, `${path}[${idx}]`, seenPaths));
        }
        if (!isValidElement<{ children?: ReactNode }>(node)) return node;

        const keySegment = node.key !== null ? `k:${String(node.key)}` : "n";
        const typeName =
          typeof node.type === "function"
            ? (node.type as { name?: string }).name || "Fn"
            : String(node.type);
        const nextPath = `${path}/${typeName}@${keySegment}`;

        if (typeof node.type === "function") {
          seenPaths.add(nextPath);
          let inst = instances.get(nextPath);
          if (!inst || inst.type !== node.type) {
            inst = {
              type: node.type,
              hookIndex: 0,
              hooks: [],
              pendingEffects: [],
            };
            instances.set(nextPath, inst);
          }
          inst.hookIndex = 0;
          const prevInstance = harness.currentInstance;
          harness.currentInstance = inst;
          let rendered: ReactNode;
          try {
            rendered = (node.type as (props: unknown) => ReactNode)(node.props);
          } finally {
            harness.currentInstance = prevInstance;
          }
          return expandNode(rendered, nextPath, seenPaths);
        }

        const nextChildren =
          node.props.children !== undefined
            ? expandNode(node.props.children, nextPath, seenPaths)
            : undefined;
        return nextChildren === node.props.children
          ? node
          : createElement(
              node.type as string,
              { ...(node.props as Record<string, unknown>) },
              nextChildren,
            );
      };

      const renderNow = () => {
        renderScheduled = false;
        const seenPaths = new Set<string>();
        harness.active = true;
        harness.onStateChange = () => {
          if (!renderScheduled) {
            renderScheduled = true;
          }
        };
        try {
          tree = expandNode(renderRoot(), "root", seenPaths);
        } finally {
          harness.active = false;
          harness.currentInstance = null;
        }

        for (const [key, inst] of instances.entries()) {
          if (!seenPaths.has(key)) {
            for (const hook of inst.hooks) {
              if ("cleanup" in hook && typeof hook.cleanup === "function") hook.cleanup();
              if ("unsubscribe" in hook && typeof hook.unsubscribe === "function") {
                hook.unsubscribe();
              }
            }
            instances.delete(key);
          }
        }

        const effectsToRun: Array<() => void> = [];
        for (const inst of instances.values()) {
          while (inst.pendingEffects.length > 0) {
            const fn = inst.pendingEffects.shift();
            if (fn) effectsToRun.push(fn);
          }
        }
        for (const fn of effectsToRun) {
          fn();
        }
      };

      const flush = async (drainAsync?: () => Promise<void>) => {
        renderNow();
        if (drainAsync) {
          await drainAsync();
        }
        if (renderScheduled) {
          renderNow();
        }
        if (drainAsync) {
          await drainAsync();
        }
        if (renderScheduled) {
          renderNow();
        }
      };

      const unmount = () => {
        for (const inst of instances.values()) {
          for (const hook of inst.hooks) {
            if ("cleanup" in hook && typeof hook.cleanup === "function") hook.cleanup();
            if ("unsubscribe" in hook && typeof hook.unsubscribe === "function") {
              hook.unsubscribe();
            }
          }
        }
        instances.clear();
        harness.active = false;
        harness.currentInstance = null;
        harness.onStateChange = null;
      };

      return {
        getTree: () => tree,
        flush,
        unmount,
      };
    }

    const collectText = (node: ReactNode): string => {
      if (node === null || node === undefined || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(collectText).join(" ");
      if (isValidElement<{ children?: ReactNode }>(node)) {
        return collectText(node.props.children);
      }
      return "";
    };

    const findElement = (
      node: ReactNode,
      predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
    ): ReactElement<Record<string, unknown>> | null => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const found = findElement(child, predicate);
          if (found) return found;
        }
        return null;
      }
      if (!isValidElement<Record<string, unknown>>(node)) return null;
      if (predicate(node)) return node;
      return findElement(node.props.children as ReactNode, predicate);
    };

    const fakeWindow: {
      __COBYTE_IOS_ENV__?: IosEmbedBootstrapEnv;
      __COBYTE_IOS_RECEIVE__?: (msg: InboundBridgeMessage) => void;
    } = {
      __COBYTE_IOS_ENV__: { platform: "ios-native-cockpit", version: "1.0", locale: "en-US" },
    };

    let bridge!: CobyteIosBridge;
    const sent: OutboundBridgeMessage[] = [];
    const pendingReplies = new Set<Promise<void>>();
    const drainReplies = async (): Promise<void> => {
      const batch = [...pendingReplies];
      if (batch.length === 0) return;
      await Promise.all(batch);
      if (pendingReplies.size > 0) {
        await drainReplies();
      }
    };
    const transport: BridgeTransport = {
      postMessage(payload) {
        sent.push(payload);
        if (payload.type !== "gateway.op") return;
        const { requestId, op, params } = payload;
        const replyTask = Promise.resolve()
          .then(() => {
            if (op === "rpc.call") {
              const method = params.method;
              if (method === "plugins.list") {
                bridge.receive({
                  type: "bridge.reply",
                  requestId,
                  ok: true,
                  result: {
                    activeRevision: 7,
                    plugins: [
                      {
                        id: "builtin.token-optimizer",
                        name: "Token Optimizer",
                        version: "1.0.0",
                        status: "active",
                        enabled: true,
                        trust: "builtin",
                        execution: "in-process",
                        config: { mode: "balanced" },
                      },
                    ],
                    approvals: [],
                  },
                });
                return;
              }
              if (method === "plugins.approvals.list") {
                bridge.receive({ type: "bridge.reply", requestId, ok: true, result: [] });
                return;
              }
              if (method === "plugins.reload") {
                bridge.receive({ type: "bridge.reply", requestId, ok: true, result: { ok: true } });
                return;
              }
            }
            if (op === "fs.ops") {
              if (params.action === "list") {
                bridge.receive({
                  type: "bridge.reply",
                  requestId,
                  ok: true,
                  result: {
                    path: "",
                    truncated: false,
                    entries: [
                      {
                        name: "app.ts",
                        path: "src/app.ts",
                        kind: "file",
                        sizeBytes: 64,
                        mtimeMs: 1_700_000_000_000,
                      },
                    ],
                  },
                });
                return;
              }
              if (params.action === "read") {
                bridge.receive({
                  type: "bridge.reply",
                  requestId,
                  ok: true,
                  result: {
                    path: "src/app.ts",
                    sizeBytes: 64,
                    truncated: false,
                    encoding: "utf8",
                    content: "const a = 1;\nconst b = 2;\nconst c = a + b;",
                  },
                });
                return;
              }
            }
            bridge.receive({ type: "bridge.reply", requestId, ok: true, result: {} });
          })
          .then(() => undefined)
          .then(() => undefined)
          .finally(() => {
            pendingReplies.delete(replyTask);
          });
        pendingReplies.add(replyTask);
      },
    };

    bridge = new CobyteIosBridge({
      transport,
      initialContext: {
        activeTab: "controlCenter",
        detentLevel: "large",
        projectId: "proj-1",
        isOnline: true,
        locale: "en",
      },
    });
    const detach = bridge.attachToWindow(fakeWindow);
    const mounted = mountStateful(() => createElement(App, { bridge }));
    const settle = () => mounted.flush(drainReplies);

    try {
      await settle();
      expect(collectText(mounted.getTree())).toContain("Token Optimizer");

      // Expand Config editor for Token Optimizer
      const configBtn = findElement(
        mounted.getTree(),
        (el) => el.type === "button" && collectText(el).trim() === "Config",
      );
      expect(configBtn).not.toBeNull();
      (configBtn?.props.onClick as (() => void) | undefined)?.();
      await settle();

      // Enter invalid JSON draft (unsaved form input)
      const textareaBefore = findElement(mounted.getTree(), (el) => el.type === "textarea");
      expect(textareaBefore).not.toBeNull();
      const unsavedDraft = "{invalid-json-draft";
      (
        textareaBefore?.props.onChange as ((e: { target: { value: string } }) => void) | undefined
      )?.({ target: { value: unsavedDraft } });
      await settle();

      // Trigger visible validation error in English
      const applyBtn = findElement(
        mounted.getTree(),
        (el) => el.type === "button" && collectText(el).includes("Apply Config Patch"),
      );
      expect(applyBtn).not.toBeNull();
      await (applyBtn?.props.onClick as (() => Promise<void>) | undefined)?.();
      await settle();

      expect(collectText(mounted.getTree())).toContain("Config patch must be valid JSON.");
      expect(findElement(mounted.getTree(), (el) => el.type === "textarea")?.props.value).toBe(
        unsavedDraft,
      );

      // Dispatch context.update switching locale en -> zh-Hans while error & draft are visible
      fakeWindow.__COBYTE_IOS_RECEIVE__?.({ type: "context.update", locale: "zh-Hans" });
      await settle();

      const zhErrorText = collectText(mounted.getTree());
      expect(zhErrorText).toContain("控制中心");
      expect(zhErrorText).toContain("配置补丁必须是有效的 JSON。");
      expect(zhErrorText).not.toContain("Config patch must be valid JSON.");
      expect(bridge.getContext().activeTab).toBe("controlCenter");
      expect(findElement(mounted.getTree(), (el) => el.type === "textarea")?.props.value).toBe(
        unsavedDraft,
      );

      // Switch back zh-Hans -> en and verify error + unsaved draft remain intact
      fakeWindow.__COBYTE_IOS_RECEIVE__?.({ type: "context.update", locale: "en" });
      await settle();

      const enErrorText = collectText(mounted.getTree());
      expect(enErrorText).toContain("Control Center");
      expect(enErrorText).toContain("Config patch must be valid JSON.");
      expect(enErrorText).not.toContain("配置补丁必须是有效的 JSON。");
      expect(findElement(mounted.getTree(), (el) => el.type === "textarea")?.props.value).toBe(
        unsavedDraft,
      );

      // Trigger visible success notice ("Hot Reload") while unsaved draft is still open
      const reloadBtn = findElement(
        mounted.getTree(),
        (el) => el.type === "button" && collectText(el).includes("Hot Reload"),
      );
      expect(reloadBtn).not.toBeNull();
      await (reloadBtn?.props.onClick as (() => Promise<void>) | undefined)?.();
      await settle();

      expect(collectText(mounted.getTree())).toContain("Hot-reloaded plugins from plugins.yml.");

      // Switch en -> zh-Hans -> en and verify success notice updates live in both directions
      fakeWindow.__COBYTE_IOS_RECEIVE__?.({ type: "context.update", locale: "zh-Hans" });
      await settle();
      expect(collectText(mounted.getTree())).toContain("已从 plugins.yml 热重载插件。");
      expect(collectText(mounted.getTree())).not.toContain(
        "Hot-reloaded plugins from plugins.yml.",
      );
      expect(findElement(mounted.getTree(), (el) => el.type === "textarea")?.props.value).toBe(
        unsavedDraft,
      );

      fakeWindow.__COBYTE_IOS_RECEIVE__?.({ type: "context.update", locale: "en" });
      await settle();
      expect(collectText(mounted.getTree())).toContain("Hot-reloaded plugins from plugins.yml.");
      expect(findElement(mounted.getTree(), (el) => el.type === "textarea")?.props.value).toBe(
        unsavedDraft,
      );

      // Switch to FilesSurface, open src/app.ts, cite a line range, and verify cite notice re-localizes live
      fakeWindow.__COBYTE_IOS_RECEIVE__?.({ type: "context.update", activeTab: "files" });
      await settle();

      const fileRow = findElement(
        mounted.getTree(),
        (el) => el.type === "button" && collectText(el).includes("app.ts"),
      );
      expect(fileRow).not.toBeNull();
      await (fileRow?.props.onClick as (() => Promise<void>) | undefined)?.();
      await settle();

      const line2Btn = findElement(
        mounted.getTree(),
        (el) => el.type === "button" && collectText(el).trim() === "2",
      );
      const line3Btn = findElement(
        mounted.getTree(),
        (el) => el.type === "button" && collectText(el).trim() === "3",
      );
      expect(line2Btn).not.toBeNull();
      expect(line3Btn).not.toBeNull();
      (line2Btn?.props.onClick as (() => void) | undefined)?.();
      await settle();
      (line3Btn?.props.onClick as (() => void) | undefined)?.();
      await settle();

      const citeBtn = findElement(
        mounted.getTree(),
        (el) => el.type === "button" && collectText(el).includes("Cite to Composer"),
      );
      expect(citeBtn).not.toBeNull();
      (citeBtn?.props.onClick as (() => void) | undefined)?.();
      await settle();

      expect(collectText(mounted.getTree())).toContain("Cited @src/app.ts:L2-L3");
      expect(sent.some((msg) => msg.type === "workbench.cite")).toBe(true);

      fakeWindow.__COBYTE_IOS_RECEIVE__?.({ type: "context.update", locale: "zh-Hans" });
      await settle();
      expect(collectText(mounted.getTree())).toContain("已引用 @src/app.ts:L2-L3");
      expect(collectText(mounted.getTree())).not.toContain("Cited @src/app.ts:L2-L3");
      expect(collectText(mounted.getTree())).toContain("src/app.ts");

      fakeWindow.__COBYTE_IOS_RECEIVE__?.({ type: "context.update", locale: "en" });
      await settle();
      expect(collectText(mounted.getTree())).toContain("Cited @src/app.ts:L2-L3");
    } finally {
      mounted.unmount();
      detach();
    }
  });
});
