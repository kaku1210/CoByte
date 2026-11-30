import type { UiLanguage } from "../uiLanguage.ts";
import { DEFAULT_COMPOSER_PLACEHOLDER } from "../composerPlaceholder.ts";
import { threadMessages } from "./threadMessages.ts";
import { settingsDetailMessages } from "./settingsDetailMessages.ts";
import { settingsText } from "./settingsCopy.ts";
import { interfaceCopy } from "./interfaceCopy.ts";
import { updateCenterMessages } from "./updateCenterMessages.ts";

const chineseComposerShortcutHints = "@ 引用文件，$ 选择技能，/ 打开命令，↑ 上一句";

const messages = {
  "composer.typeAnswer": ["Type your answer", "输入你的回答"],
  "composer.compactionUnavailable": ["Compacting is unavailable right now", "当前无法压缩上下文"],
  "thread.autoSettle.followSettings": ["Follow settings", "遵循设置"],
  "thread.autoSettle.never": ["Never", "从不"],
  ...threadMessages,
  ...settingsDetailMessages,
  ...updateCenterMessages,
  "common.search": ["Search", "搜索"],
  "common.close": ["Close", "关闭"],
  "common.cancel": ["Cancel", "取消"],
  "common.goBack": ["Go back", "后退"],
  "common.goForward": ["Go forward", "前进"],
  "navigation.home": ["CoByte home", "CoByte 首页"],
  "navigation.homeArea": ["Home", "首页"],
  "navigation.settings": ["Settings", "设置"],
  "navigation.pullRequests": ["Pull requests", "拉取请求"],
  "navigation.usage": ["Usage", "用量"],
  "navigation.toggleSidebar": ["Toggle main sidebar", "显示或隐藏主侧栏"],
  "pullRequests.search": ["Search pull requests", "搜索拉取请求"],
  "pullRequests.scope": ["Pull request scope", "拉取请求筛选范围"],
  "pullRequests.breadcrumb": ["Pull requests breadcrumb", "拉取请求导航路径"],
  "pullRequests.noProjects": ["No projects in this workspace", "工作区没有项目"],
  "pullRequests.addProjectDescription": [
    "Add a project, and the pull requests from its repository appear here.",
    "添加项目后，可以在这里查看该仓库的拉取请求。",
  ],
  "pullRequests.empty": ["No pull requests", "没有拉取请求"],
  "pullRequests.noFiltered": ["Nothing under these filters", "没有符合筛选条件的拉取请求"],
  "pullRequests.noFilteredDescription": [
    "Widen the state, involvement or project filter to see more.",
    "扩大状态、参与范围或项目的筛选条件，查看更多结果。",
  ],
  "pullRequests.emptyDescription": [
    "Pull requests from every project in this workspace appear here.",
    "这里会显示工作区各项目的拉取请求。",
  ],
  "usage.breadcrumb": ["Usage breadcrumb", "用量导航路径"],
  "usage.period": ["Usage period", "用量统计时段"],
  "usage.period.1": ["Past 24h", "过去 24 小时"],
  "usage.period.7": ["7 days", "7 天"],
  "usage.period.30": ["30 days", "30 天"],
  "usage.period.90": ["90 days", "90 天"],
  "usage.metric": ["Usage metric", "用量指标"],
  "usage.metric.cost": ["Cost", "费用"],
  "usage.metric.tokens": ["Tokens", "Token 数"],
  "usage.metric.limits": ["Limits", "额度"],
  "usage.refreshLimits": ["Refresh limits", "刷新额度"],
  "usage.refreshUsage": ["Refresh usage", "刷新用量"],
  "palette.label": ["Command palette", "命令面板"],
  "palette.back": ["Back", "返回"],
  "palette.placeholder.root": [
    "Search commands, projects, and threads...",
    "搜索命令、项目和会话…",
  ],
  "palette.placeholder.root-browse": [
    "Enter project path (e.g. ~/projects/my-app)",
    "输入项目路径（如 ~/projects/my-app）",
  ],
  "palette.placeholder.submenu": ["Search...", "搜索…"],
  "palette.placeholder.submenu-browse": [
    "Enter path (e.g. ~/projects/my-app)",
    "输入路径（如 ~/projects/my-app）",
  ],
  "panel.threadDetails": ["Toggle thread details panel", "显示或隐藏会话详情"],
  "panel.threadDetailsTooltip": ["Toggle thread details", "显示或隐藏会话详情"],
  "panel.terminal": ["Toggle terminal drawer", "显示或隐藏终端"],
  "panel.terminalUnavailable": ["Terminal drawer is unavailable", "终端不可用"],
  "panel.right": ["Toggle right panel", "显示或隐藏右侧面板"],
  "panel.rightUnavailable": ["Right panel is unavailable", "右侧面板不可用"],
  "panel.restore": ["Restore panel size", "还原面板大小"],
  "panel.maximize": ["Maximize panel", "最大化面板"],
  "settings.language": ["Interface language", "界面语言"],
  "settings.languageDescription": [
    "Choose the interface language for this device.",
    "选择这台设备上的界面语言。",
  ],
  "settings.followSystem": ["Follow system", "跟随系统"],
  "settings.languageSaveFailed": ["Could not save the interface language", "无法保存界面语言"],
  "settings.sections": ["Settings sections", "设置分类"],
  "settings.content": ["Settings content", "设置内容"],
  "settings.breadcrumb": ["Settings breadcrumb", "设置导航路径"],
  "settings.search": ["Search settings", "搜索设置"],
  "settings.searchResults": ["Settings search results", "设置搜索结果"],
  "settings.noSearchResults": ["No settings found", "没有找到设置项"],
  "settings.clearSearch": ["Clear settings search", "清除设置搜索"],
  "settings.restoreDefaults": ["Restore device defaults", "恢复设备默认设置"],
  "settings.advanced": ["Advanced", "高级设置"],
  "settings.appearance.mode": ["Appearance mode", "外观模式"],
  "settings.appearance.system": ["System", "跟随系统"],
  "settings.appearance.light": ["Light", "浅色"],
  "settings.appearance.dark": ["Dark", "深色"],
  "settings.appearance.use.system": ["Follow the system appearance", "跟随系统外观"],
  "settings.appearance.use.light": ["Use light mode", "使用浅色模式"],
  "settings.appearance.use.dark": ["Use dark mode", "使用深色模式"],
  "settings.appearance.colorScheme": ["Color scheme", "配色模式"],
  "settings.appearance.theme": ["Theme", "主题"],
  "settings.appearance.createTheme": ["Create theme", "创建主题"],
  "settings.appearance.addTheme": ["Add theme", "添加主题"],
  "settings.appearance.widthComfortable": ["Comfortable", "舒适"],
  "settings.appearance.widthDefault": ["Comfortable (default)", "舒适（默认）"],
  "settings.appearance.widthWide": ["Wide", "宽屏"],
  "settings.appearance.widthFull": ["Full", "全宽"],
  "settings.appearance.effortWord": ["Word", "文字"],
  "settings.appearance.effortDefault": ["Word (default)", "文字（默认）"],
  "settings.appearance.effortBars": ["Bars", "条形"],
  "settings.time.system": ["System default", "系统默认"],
  "settings.time.twelve": ["12-hour", "12 小时制"],
  "settings.time.twentyFour": ["24-hour", "24 小时制"],
  "settings.time.format": ["Timestamp format", "时间格式"],
  "settings.chat.sendShortcut": ["Send shortcut", "发送快捷键"],
  "settings.chat.multilineSend": [
    "{modifier} + Enter for multiline prompts",
    "多行消息用 {modifier} + Enter 发送",
  ],
  "settings.chat.alwaysSend": ["{modifier} + Enter always", "始终用 {modifier} + Enter 发送"],
  "settings.chat.followUp": ["Follow-up behavior", "后续消息处理"],
  "settings.chat.queue": ["Queue", "排队等待"],
  "settings.chat.steer": ["Steer", "引导当前任务"],
  "settings.diffs.stacked": ["Stacked", "上下排列"],
  "settings.diffs.split": ["Split", "左右并排"],
  "settings.diffs.redGreen": ["Red & green", "红色与绿色"],
  "settings.diffs.redGreenDefault": ["Red & green (default)", "红色与绿色（默认）"],
  "settings.diffs.blueOrange": ["Blue & orange", "蓝色与橙色"],
  "settings.diffs.expanded": ["Expanded", "展开"],
  "settings.diffs.collapsed": ["Collapsed", "折叠"],
  "project.add": ["Add project", "添加项目"],
  "project.addAction": ["Add", "添加"],
  "project.createAndAdd": ["Create & Add", "创建并添加"],
  "project.localFolder": ["Local folder", "本地文件夹"],
  "project.browseFolder": ["Browse a folder on disk", "浏览磁盘上的文件夹"],
  "project.loadingFolders": ["Loading folders...", "正在加载文件夹…"],
  "project.new": ["New project", "新建项目"],
  "project.newDescription": [
    "Start a new Git repository from a name",
    "输入项目名称以创建 Git 仓库",
  ],
  "project.name": ["Project name", "项目名称"],
  "project.repository": ["{host} repository", "{host} 仓库"],
  "project.cloneRemote": ["Clone from a remote URL", "从远程 URL 克隆"],
  "project.cloneProvider": ["Clone {host} {path}", "克隆 {host} 的 {path}"],
  "project.setupRequired": ["Setup Required", "需要配置"],
  "project.sources": ["Sources", "项目来源"],
  "project.none": ["No project", "无项目"],
  "project.all": ["All projects", "所有项目"],
  "project.search": ["Search projects", "搜索项目"],
  "project.searchPlaceholder": ["Search projects...", "搜索项目…"],
  "project.settings": ["Project settings", "项目设置"],
  "project.copyPath": ["Copy path", "复制路径"],
  "project.pin": ["Pin project", "固定项目"],
  "project.unpin": ["Unpin project", "取消固定项目"],
  "project.choose": ["Choose a project", "选择项目"],
  "project.noMatches": ["No matching projects.", "没有匹配的项目。"],
  "project.addToStart": ["Add a project to start", "添加项目以开始"],
  "project.startWithout": ["or start without a project", "或在无项目模式下开始"],
  "project.empty": ["No projects yet", "还没有项目"],
  "project.addForFirstThread": [
    "Add a project to start your first thread.",
    "添加项目以开始第一个会话。",
  ],
  "project.addOrStartWithout": [
    "Add a project, or start without one.",
    "可以添加项目，也可以直接开始。",
  ],
  "project.startScratch": ["Start without a project", "不选项目，直接开始"],
  "thread.new": ["New thread", "新建会话"],
  "thread.breadcrumb": ["Thread breadcrumb", "会话导航路径"],
  "thread.openParent": ["Open parent thread: {title}", "打开上级会话：{title}"],
  "thread.title": ["Thread title", "会话标题"],
  "thread.conversation": ["Conversation", "会话内容"],
  "thread.actions": ["Thread actions for {title}", "「{title}」的会话操作"],
  "thread.noActive": ["No active thread", "没有打开的会话"],
  "thread.pick": ["Pick a thread to continue", "选择一个会话继续"],
  "thread.pickDescription": [
    "Select an existing thread or create a new one to get started.",
    "选择已有会话，或新建会话开始工作。",
  ],
  "thread.search": ["Search threads", "搜索会话"],
  "thread.searchResults": ["Thread search results", "会话搜索结果"],
  "thread.searching": ["Searching thread messages…", "正在搜索会话消息…"],
  "thread.noMatches": ["No threads found", "没有找到会话"],
  "thread.clearSearch": ["Clear thread search", "清除会话搜索"],
  "thread.filterByProject": ["Filter threads by project", "按项目筛选会话"],
  "thread.filteredByProject": [
    "Filter threads by project: {projects}",
    "按项目筛选会话：{projects}",
  ],
  "thread.newInProjectHint": [
    "New thread in current project: Shift+click",
    "在当前项目中新建会话：Shift+点击",
  ],
  "thread.newInProject": ["New thread in {project}", "在「{project}」中新建会话"],
  "thread.empty": ["No threads yet", "还没有会话"],
  "thread.emptyInProjects": ["No threads in these projects yet", "这些项目还没有会话"],
  "thread.pinned": ["Pinned", "已固定"],
  "thread.working": ["Working", "进行中"],
  "thread.settled": ["Settled", "已收起"],
  "thread.snoozed": ["Snoozed", "已稍后提醒"],
  "composer.heading": ["What should we work on?", "今天要做些什么？"],
  "composer.projectHeadingPrefix": ["What should we build in", "在项目"],
  "composer.projectHeadingSuffix": ["?", "里做些什么？"],
  "composer.projectHeadingStacked": ["What should we build?", "这个项目要做些什么？"],
  "composer.region": ["Message input", "消息输入区"],
  "composer.message": ["Message", "消息"],
  "composer.messageThread": ["Message {title}", "给「{title}」发送消息"],
  "composer.chooseToStart": [" to start", "以开始"],
  "composer.enableProvider": ["Enable a provider in Settings", "在设置中启用模型服务商"],
  "composer.enableProviderToSend": [
    "Enable a provider in Settings to send a message",
    "在设置中启用模型服务商后即可发送消息",
  ],
  "composer.askAnything": ["Ask anything...", "输入你的任务…"],
  "composer.declineWithFeedback": ["Send feedback to decline this request", "发送反馈以拒绝此请求"],
  "composer.declineAndRedirect": [
    "Send a message to decline and redirect the agent",
    "发送消息以拒绝此请求并给代理新的指示",
  ],
  "composer.chooseOptionAbove": ["Choose an option above", "从上方选择一项"],
  "composer.answerOrSelectedOption": [
    "Type your own answer, or leave this blank to use the selected option",
    "输入你的回答，或留空以使用已选选项",
  ],
  "composer.planFeedback": [
    "Add feedback to refine the plan, or leave this blank to implement it",
    "输入反馈以完善计划，或留空以执行计划",
  ],
  "composer.chooseProjectAbove": [
    "Choose a project above to start a thread",
    "从上方选择项目以新建会话",
  ],
  "composer.placeholder": [
    DEFAULT_COMPOSER_PLACEHOLDER,
    `输入你的任务。${chineseComposerShortcutHints}`,
  ],
  "composer.acceptSuggestion": ["Use suggestion", "采用建议"],
  "composer.suggestionPreference": ["Suggestion preference", "建议倾向"],
  "composer.generateWithPreference": ["Generate with current preference", "按当前倾向生成建议"],
  "composer.suggestionPreferenceHelp": [
    "Click the suggestion button or press Enter to generate. Editing or clicking outside does not generate. Cleared after your next message is sent.",
    "点击建议按钮或按 Enter 才生成；编辑或点击框外不会生成。下一条消息发送成功后清空。",
  ],
  "composer.promptSuggestionEmpty": ["No suggestion", "暂无建议"],
  "composer.promptSuggestionEmpty.not-configured": [
    "No suggestion · Check the suggestion settings and select a model",
    "暂无建议 · 请检查推荐设置并选择模型",
  ],
  "composer.promptSuggestionEmpty.turn-not-ready": [
    "No suggestion · This turn isn't ready",
    "暂无建议 · 本轮回复尚不可用于推荐",
  ],
  "composer.promptSuggestionEmpty.provider-disabled": [
    "No suggestion · The selected provider is disabled for this project",
    "暂无建议 · 当前项目未启用推荐模型的服务商",
  ],
  "composer.promptSuggestionEmpty.provider-unavailable": [
    "No suggestion · The selected provider is unavailable. Check its status or switch models.",
    "暂无建议 · 推荐服务商不可用，请检查服务商状态或切换模型",
  ],
  "composer.promptSuggestionEmpty.missing-context": [
    "No suggestion · This turn doesn't have enough conversation text",
    "暂无建议 · 本轮缺少可用于推荐的对话文字",
  ],
  "composer.promptSuggestionEmpty.quota-exhausted": [
    "No suggestion · The selected model has reached its usage limit. You can switch models.",
    "暂无建议 · 所选模型额度已用尽，可切换推荐模型",
  ],
  "composer.promptSuggestionEmpty.no-next-step": [
    "No suggestion · The model didn't find a useful next step",
    "暂无建议 · 模型未找到合适的下一步",
  ],
  "composer.promptSuggestionEmpty.invalid-suggestion": [
    "No suggestion · The model returned an empty or too-long prompt",
    "暂无建议 · 模型返回的指令为空或过长",
  ],
  "composer.promptSuggestionFailed": [
    "Couldn't generate a suggestion · Check the model or connection",
    "建议生成失败 · 请检查推荐模型或连接",
  ],
  "composer.promptSuggestionRetry": ["Retry", "重试"],
  "composer.promptSuggestionRetrying": ["Retrying suggestion…", "正在重试推荐…"],
  "composer.promptSuggestionGenerating": ["Generating the next prompt…", "正在生成下一步提示…"],
  "composer.promptSuggestionReady": ["Next prompt is ready", "下一步提示已生成"],
  "composer.promptSuggestionBlocked": ["Next prompt needs attention", "下一步提示暂不可生成"],
  "composer.promptSuggestionRegenerate": [
    "Click to regenerate · makes another model request",
    "点击重新生成 · 会再发起一次模型请求",
  ],
  "composer.promptSuggestionRetryAction": ["Click to retry", "点击重试生成下一步提示"],
  "composer.promptSuggestionUnavailable.running": [
    "Conversation in progress · suggestions follow the reply",
    "会话进行中 · 回答结束后生成下一步提示",
  ],
  "composer.promptSuggestionUnavailable.draft": [
    "Draft has content · suggestions resume when it is empty",
    "草稿已有内容 · 清空后可生成下一步提示",
  ],
  "composer.promptSuggestionUnavailable.approval": [
    "Waiting for your response or approval",
    "请先处理当前提问或审批",
  ],
  "composer.promptSuggestionUnavailable.busy": [
    "Next prompt is temporarily unavailable while the composer is busy",
    "输入区忙碌中 · 下一步提示暂不可用",
  ],
  "composer.promptSuggestionUnavailable.no-turn": [
    "Complete a reply before generating a next prompt",
    "完成一轮对话后可生成下一步提示",
  ],
  "composer.promptSuggestionUnavailable.off": [
    "Next prompt suggestions are off · enable them in Chat settings",
    "下一步提示已关闭 · 可在聊天设置中开启",
  ],
  "composer.promptSuggestionUnavailable.permission": [
    "This connection cannot generate suggestions",
    "当前连接没有生成下一步提示的权限",
  ],
  "composer.promptSuggestionUnavailable.provider-loading": [
    "Loading the suggestion provider…",
    "正在读取下一步提示的服务商状态…",
  ],
  "composer.contextWindow": ["Context window", "上下文用量"],
  "composer.contextWindowUsed": ["Context window {percentage} used", "上下文已用 {percentage}"],
  "composer.contextLoading": ["Loading the latest context report…", "正在读取最近一次上下文用量…"],
  "composer.contextNotReported": [
    "The provider has not reported context usage. Unknown is not zero.",
    "服务商暂未上报上下文用量，未知不等于零。",
  ],
  "composer.contextLimitNotReported": [
    "The provider has not reported its context limit; a percentage is unavailable.",
    "服务商未上报上下文上限，暂时无法计算百分比。",
  ],
  "composer.contextTotalProcessed": ["Total processed", "累计处理量"],
  "composer.contextCost": ["Cost", "费用"],
  "composer.contextCompact": ["Compact now", "立即压缩"],
  "composer.contextAutoCompact": [
    "Context compacts automatically when needed.",
    "需要时会自动压缩上下文。",
  ],
  "composer.contextAutoCompactThreshold": [
    "Compacts automatically at about {tokens} tokens.",
    "约 {tokens} tokens 时自动压缩上下文。",
  ],
  "composer.attach": ["Attach files", "添加附件"],
  "composer.send": ["Submit message", "发送消息"],
  "composer.expand": ["Expand composer", "展开输入区"],
  "composer.stop": ["Stop generation", "停止生成"],
  "composer.interrupt": ["Interrupt", "中断"],
  "composer.sending": ["Sending...", "正在发送…"],
  "composer.refinePlan": ["Refine", "完善计划"],
  "composer.implementPlan": ["Implement", "执行计划"],
  "composer.implementationActions": ["Implementation actions", "计划执行操作"],
  "composer.implementPlanInNewThread": ["Implement in a new thread", "在新会话中执行计划"],
  "composer.plan": ["Plan", "规划"],
  "composer.build": ["Build", "执行"],
  "composer.planModeHint": [
    "Plan mode. Click to return to normal build mode",
    "规划模式。点击返回执行模式",
  ],
  "composer.buildModeHint": [
    "Default mode. Click to enter plan mode",
    "执行模式。点击进入规划模式",
  ],
  "permission.fullAccess": ["Full access", "完全访问"],
  "permission.supervised": ["Supervised", "受监督"],
  "permission.supervisedDescription": [
    "Ask before commands and file changes.",
    "执行命令和修改文件前先询问。",
  ],
  "permission.autoAcceptEdits": ["Auto-accept edits", "自动批准编辑"],
  "permission.autoAcceptEditsDescription": [
    "Auto-approve edits, ask before other actions.",
    "自动批准文件修改，其他操作前先询问。",
  ],
  "permission.auto": ["Auto", "自动"],
  "permission.autoDescription": [
    "Supported providers approve routine actions; others still ask.",
    "支持的服务商会批准常规操作，其他服务商仍会询问。",
  ],
  "permission.fullAccessDescription": [
    "Allow commands and edits without prompts.",
    "无需确认即可执行命令和修改文件。",
  ],
  "permission.label": ["Permissions: {mode}", "权限：{mode}"],
  "permission.title": ["Permissions", "权限"],
  "permission.tooltip": ["Permissions: {mode}. {description}", "权限：{mode}。{description}"],
  "common.more": ["More", "更多"],
  "settings.notifications.title": ["Thread notifications", "会话通知"],
  "settings.notifications.description": [
    "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while CoByte is open.",
    "会话完成、失败、需要回答或审批时发送系统通知。CoByte 打开期间在此设备生效。",
  ],
  "settings.notifications.off": ["Off", "关闭"],
  "settings.notifications.system": ["Notifications only", "仅系统通知"],
  "settings.notifications.sound": ["Sound only", "仅声音"],
  "settings.notifications.both": ["Notifications with sound", "系统通知和声音"],
  "settings.notifications.secureContext": [
    "Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.",
    "通知需要使用支持通知的 HTTPS 浏览器页面或桌面应用。仍可选择仅声音。",
  ],
  "settings.notifications.unavailable": [
    "Notifications are unavailable in this browser. Sound only is still available.",
    "此浏览器无法发送通知。仍可选择仅声音。",
  ],
  "settings.notifications.permission": [
    "Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.",
    "请在浏览器或系统设置中允许通知，再重新选择此选项。仍可选择仅声音。",
  ],
  "settings.projectSort.updated": ["Last user message", "最近的用户消息"],
  "settings.projectSort.label": ["Project order", "项目排序"],
  "settings.projectSort.created": ["Created at", "创建时间"],
  "settings.projectSort.manual": ["Manual", "手动排序"],
  "settings.quit.direct": ["Direct", "直接退出"],
  "settings.quit.hold": ["Hold", "长按"],
  "settings.quit.doublePress": ["Double press", "按两次"],
  "composer.resume": ["Resume thread", "继续会话"],
  "composer.updateQueued": ["Update queued message", "更新排队消息"],
  "composer.compactAndSend": ["Compact and send", "压缩后发送"],
  "composer.queue": ["Queue message", "将消息排队"],
  "composer.steer": ["Steer message", "引导当前任务"],
  "approval.decline": ["Decline", "拒绝"],
  "approval.approve": ["Approve", "批准"],
  "approval.allowSession": ["Always allow this session", "本次会话始终允许"],
  "approval.moreOptions": ["More approval options", "更多审批选项"],
} as const satisfies Record<string, readonly [english: string, simplifiedChinese: string]>;

export type MessageKey = keyof typeof messages;
export type MessageValues = Readonly<Record<string, string | number>>;

const chineseUiText = new Map<string, string>(Object.values(messages).map(([en, zh]) => [en, zh]));

/**
 * Translates app-owned copy shared by clients; user content must never pass through this lookup.
 * @param language Resolved interface language for the current client.
 * @param source Original interface copy, retained when no Chinese entry exists.
 * @returns Translated copy or the unchanged source; never modifies identifiers or message data.
 */
export function translateUiText(
  language: UiLanguage,
  source: string,
  values?: MessageValues,
  preferredTranslation?: (source: string) => string,
): string {
  const trimmed = source.trim();
  const preferred = preferredTranslation?.(trimmed);
  const translated =
    preferred && preferred !== trimmed
      ? preferred
      : language === "zh-CN"
        ? (chineseUiText.get(trimmed) ?? settingsText(trimmed) ?? interfaceCopy[trimmed])
        : undefined;
  return formatMessage(
    translated === undefined ? source : source.replace(trimmed, () => translated),
    values,
  );
}

function formatMessage(message: string, values?: MessageValues): string {
  return values
    ? message.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (placeholder, name: string) => {
        const value = values[name];
        return value === undefined ? placeholder : String(value);
      })
    : message;
}

export function translate(
  language: UiLanguage,
  key: MessageKey,
  values?: MessageValues,
  preferredTranslation?: (source: string) => string,
): string {
  const source = messages[key][0];
  const preferred = preferredTranslation?.(source);
  const message =
    preferred && preferred !== source ? preferred : messages[key][language === "zh-CN" ? 1 : 0];
  return formatMessage(message, values);
}
