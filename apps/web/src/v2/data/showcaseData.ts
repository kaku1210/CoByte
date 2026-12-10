/* oxlint-disable cobyte/no-untranslated-copy -- static M1 visual showcase fixture data */
export type V2ThreadDotStatus = "running" | "thinking" | "waiting" | "error" | "unread" | "idle";

export interface V2ShowcaseMessageItem {
  readonly id: string;
  readonly kind: "user" | "work-summary" | "edit-file" | "assistant" | "code" | "subagent" | "plan";
  readonly text?: string;
  readonly summary?: string;
  readonly steps?: ReadonlyArray<string>;
  readonly filePath?: string;
  readonly added?: number;
  readonly removed?: number;
  readonly diffPreview?: string;
  readonly language?: string;
  readonly runnable?: boolean;
  readonly subagentTitle?: string;
  readonly subagentElapsed?: string;
  readonly planTitle?: string;
  readonly planSteps?: ReadonlyArray<string>;
}

export interface V2ShowcaseThread {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: V2ThreadDotStatus;
  readonly branch: string;
  readonly worktree: boolean;
  readonly dirtyFiles: number;
  readonly dirtyAdded: number;
  readonly dirtyRemoved: number;
  readonly prNumber?: number;
  readonly parentId?: string;
  readonly childKind?: "side-chat" | "subtask" | "subagent";
  readonly isSideChat?: boolean;
  readonly parentTitle?: string;
  readonly isDraft?: boolean;
  readonly isRunning?: boolean;
  readonly contextPct?: number;
  readonly activeSubagents?: number;
  readonly activeTerminals?: number;
  readonly activeSideChats?: number;
  readonly queuedPrompts?: ReadonlyArray<string>;
  readonly taskProgress?: {
    readonly done: number;
    readonly total: number;
    readonly currentStep: string;
    readonly steps?: ReadonlyArray<{ readonly label: string; readonly done: boolean }>;
  };
  readonly pendingApproval?: {
    readonly kind: "control-plane" | "provider-tool";
    readonly summary: string;
    readonly ttlLabel?: string;
    readonly supportsAlwaysAllow?: boolean;
  };
  readonly rateLimitCooldown?: {
    readonly label: string;
    readonly fallbackModel: string;
  };
  readonly items: ReadonlyArray<V2ShowcaseMessageItem>;
}

export interface V2ShowcaseProject {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export const V2_SHOWCASE_PROJECTS: ReadonlyArray<V2ShowcaseProject> = [
  { id: "proj-cobyte", name: "CoByte", path: "E:\\CoByte" },
  { id: "proj-relay", name: "cobyte-relay", path: "E:\\cobyte-relay" },
];

export const V2_SHOWCASE_THREADS: ReadonlyArray<V2ShowcaseThread> = [
  {
    id: "demo-optical-engine",
    projectId: "proj-cobyte",
    title: "Web UI V2 · 光学材质与无框对话纸面",
    status: "waiting",
    branch: "feat/web-ui-v2-reboot",
    worktree: true,
    dirtyFiles: 4,
    dirtyAdded: 142,
    dirtyRemoved: 38,
    prNumber: 42,
    contextPct: 42,
    activeSubagents: 1,
    activeTerminals: 1,
    activeSideChats: 1,
    taskProgress: {
      done: 3,
      total: 5,
      currentStep: "Align 3-element Slim Composer and 4-in-1 popover tokens",
      steps: [
        { label: "Build 4 optical materials & T2/T1/T0 glass tiers", done: true },
        { label: "Implement recursive parent-child directory tree", done: true },
        { label: "Align 3-element Slim Composer & effort fill bar", done: true },
        { label: "Wire M2 binary split-tree breathing seam", done: false },
        { label: "Replace settings with native paper 7-category pane", done: false },
      ],
    },
    pendingApproval: {
      kind: "provider-tool",
      summary: "Run `vp test run apps/web/src/v2/` in E:\\CoByte",
      supportsAlwaysAllow: true,
    },
    items: [
      {
        id: "m1",
        kind: "user",
        text: "把主工作区重做成“静如纸、动如玻璃”的无框纸面风格：去掉 V1 粗线盒子与重复底栏，只保留左侧极简目录、顶部 36px 单行无框头、杂志纸面直排消息流和底部 3 元素输入框。",
      },
      {
        id: "m2",
        kind: "work-summary",
        summary: "Thought 1.4s · Read 3 files · Verified optical tokens",
        steps: [
          "Read openspec/changes/cobyte-web-ui-v2/prototypes/09-v2-spatial-material-showroom.html",
          "Read openspec/changes/cobyte-web-ui-v2/prototypes/10-v2-page-controls-anatomy-showroom.html",
          "Checked Electron WCO right inset (138px) and drag-region hit-testing",
        ],
      },
      {
        id: "m3",
        kind: "edit-file",
        filePath: "apps/web/src/v2/styles/v2.css",
        added: 86,
        removed: 14,
        diffPreview: [
          "@@ -18,6 +18,12 @@ [data-v2-root='true']",
          "-  border: 1px solid var(--border);",
          "+  background: var(--v2-t0);",
          "+  /* 0px static seam; panels separate by 2%-4% mica tone steps */",
          "+  --v2-wco-right: 138px;",
          "+  --v2-aux-line: 0 0 0 0.5px rgba(255, 255, 255, 0.08);",
        ].join("\n"),
      },
      {
        id: "m4",
        kind: "assistant",
        text: "已完成核心视觉基座的纯血隔离搭建：整个画布位于 `apps/web/src/v2/` 下，完全不引入 V1 的 `Sidebar`、`ChatView` 或重边框卡片样式。左右两栏通过 `tone-1` 与 `tone-0` 的细微云母阶差自然分界，顶栏已配置原生窗口拖拽区与 Windows 窗口控制按钮安全避让。",
      },
      {
        id: "m5",
        kind: "code",
        language: "bash",
        runnable: true,
        text: "vp test run apps/web/src/v2/\nnode scripts/check-seams.ts --base develop",
      },
      {
        id: "m6",
        kind: "subagent",
        subagentTitle: "Audit Windows WCO & macOS traffic-light safe zones",
        subagentElapsed: "18s",
      },
      {
        id: "m7",
        kind: "plan",
        planTitle: "M2 Spatial Split-Tree & Smart Breathing Seam",
        planSteps: [
          "Mount recursive binary split tree with 0px static seam and 7px drag expansion",
          "Add tear-off floating frosted windows (min 180x120) and 5-tier Container Queries",
          "Unify Terminal, Diff, and Preview under 34px chromeless headers",
        ],
      },
    ],
  },
  {
    id: "demo-running-queue",
    projectId: "proj-cobyte",
    title: "验证运行态 Queued 队列与高上下文压缩提示",
    status: "running",
    branch: "feat/web-ui-v2-reboot",
    worktree: true,
    dirtyFiles: 2,
    dirtyAdded: 41,
    dirtyRemoved: 9,
    isRunning: true,
    contextPct: 79,
    activeTerminals: 1,
    queuedPrompts: [
      "完成后顺手检查浅色「白昼冰晶」下的代码块对比度",
      "把设置页顶栏也加上同样的 138px WCO 避让",
    ],
    items: [
      {
        id: "r1",
        kind: "user",
        text: "请跑一遍 @cobyte/web 的类型检查和 Chromium 浏览器测试，确保四种光学材质切换时文字对比度都达标。",
      },
      {
        id: "r2",
        kind: "work-summary",
        summary: "Thinking · Running browser contrast assertions (2/4 materials)",
        steps: [
          "Checking obsidian-aurora contrast ratio (14.2:1 primary / 7.8:1 secondary)",
          "Checking daylight-ice contrast ratio (16.4:1 primary / 7.4:1 secondary)",
        ],
      },
    ],
  },
  {
    id: "demo-side-chat",
    projectId: "proj-cobyte",
    parentId: "demo-optical-engine",
    childKind: "side-chat",
    title: "Side Chat · 对比黑曜极光与星云流体透光率",
    status: "thinking",
    branch: "feat/web-ui-v2-reboot",
    worktree: true,
    dirtyFiles: 0,
    dirtyAdded: 0,
    dirtyRemoved: 0,
    isSideChat: true,
    parentTitle: "Web UI V2 · 光学材质与无框对话纸面",
    items: [
      {
        id: "s1",
        kind: "user",
        text: "星云流体半透在长代码阅读时 78% 透明度会不会干扰专注？",
      },
      {
        id: "s2",
        kind: "assistant",
        text: "默认深色锁定为 **黑曜极光琉璃**（纸面 `92%` 不透明度），长时间看代码几乎零干扰；**星云流体半透** 作为可选展示向材质，让喜欢氛围透光的用户自由切换。",
      },
    ],
  },
  {
    id: "demo-wco-subagent",
    projectId: "proj-cobyte",
    parentId: "demo-optical-engine",
    childKind: "subagent",
    title: "子任务 · 审计 Windows WCO 与安全区",
    status: "running",
    branch: "feat/web-ui-v2-reboot",
    worktree: true,
    dirtyFiles: 0,
    dirtyAdded: 0,
    dirtyRemoved: 0,
    parentTitle: "Web UI V2 · 光学材质与无框对话纸面",
    items: [
      {
        id: "sa1",
        kind: "user",
        text: "检查 Windows 138px 窗口控制按钮避让区与顶栏拖拽区域是否冲突。",
      },
      {
        id: "sa2",
        kind: "edit-file",
        filePath: "E:/CoByte/apps/web/src/v2/styles/v2.css",
        added: 0,
        removed: 0,
      },
      {
        id: "sa3",
        kind: "assistant",
        text: "已确认 `html.electron-windows` 下自定义琉璃胶囊窗口按钮与顶栏拖拽区域无冲突，且交互按钮均已标注 `.v2-no-drag`。",
      },
    ],
  },
  {
    id: "demo-wco-mac-check",
    projectId: "proj-cobyte",
    parentId: "demo-wco-subagent",
    childKind: "subtask",
    title: "二级子任务 · macOS 交通灯避让与全屏回退",
    status: "unread",
    branch: "feat/web-ui-v2-reboot",
    worktree: true,
    dirtyFiles: 0,
    dirtyAdded: 0,
    dirtyRemoved: 0,
    parentTitle: "子任务 · 审计 Windows WCO 与安全区",
    items: [
      {
        id: "l2-1",
        kind: "user",
        text: "验证 macOS 非全屏时左侧 74px 交通灯安全区与全屏后归零。",
      },
      {
        id: "l2-2",
        kind: "assistant",
        text: "已确认 `html:not(.electron-fullscreen).electron-macos` 下 `--v2-traffic-left: 74px` 生效，全屏自动释放。",
      },
    ],
  },
  {
    id: "demo-new-draft",
    projectId: "proj-cobyte",
    title: "New Session",
    status: "idle",
    branch: "develop",
    worktree: false,
    dirtyFiles: 0,
    dirtyAdded: 0,
    dirtyRemoved: 0,
    isDraft: true,
    items: [],
  },
  {
    id: "demo-relay-audit",
    projectId: "proj-relay",
    title: "E2EE Relay 断线重连与配对地址展示",
    status: "unread",
    branch: "develop",
    worktree: false,
    dirtyFiles: 1,
    dirtyAdded: 24,
    dirtyRemoved: 3,
    rateLimitCooldown: {
      label: "Rate-limited on primary account · 42s remaining",
      fallbackModel: "Claude Opus 5.5",
    },
    items: [
      {
        id: "rl1",
        kind: "user",
        text: "检查配对链接在 local-only 模式下是否正确展示本机回环地址与一键复制按钮。",
      },
      {
        id: "rl2",
        kind: "assistant",
        text: "已验证 `http://127.0.0.1:3773` 与「复制地址」按钮在 `local-only` 下正常呈现，且不对外网暴露端口。",
      },
    ],
  },
  {
    id: "demo-idle-cleanup",
    projectId: "proj-relay",
    title: "旧版工作树与缓存目录清理",
    status: "idle",
    branch: "main",
    worktree: false,
    dirtyFiles: 0,
    dirtyAdded: 0,
    dirtyRemoved: 0,
    items: [
      {
        id: "ic1",
        kind: "user",
        text: "清理过期的 detached worktree。",
      },
      {
        id: "ic2",
        kind: "assistant",
        text: "已完成清理并校验 `git worktree list`。",
      },
    ],
  },
];
