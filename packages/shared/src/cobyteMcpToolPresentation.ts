export type CoByteMcpToolLogo = "cobyte";

export interface CoByteMcpToolPresentation {
  readonly displayName: string;
  readonly logo: CoByteMcpToolLogo;
}

export type CoByteMcpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "task-list-read"
  | "task-list-update"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user";

export interface CoByteMcpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "cobyte" | "browser" | "device" | "pull-request";
  readonly summaryAction: CoByteMcpToolSummaryAction;
}

function tool(
  labels: CoByteMcpToolDefinition["labels"],
  summaryAction: CoByteMcpToolSummaryAction,
  icon: CoByteMcpToolDefinition["icon"] = "cobyte",
  displayName = `${labels[0]} ${labels[3]}`,
): CoByteMcpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "cobyte-direct" for CoByte tools kept out of Code Mode.
const COBYTE_MCP_SERVER_ALIASES = new Set(["cobyte", "cobyte-direct", "cobyte_direct"]);

const COBYTE_MCP_TOOLS: Readonly<Record<string, CoByteMcpToolDefinition>> = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "CoByte threads"], "thread-create"),
  cobyte_thread_start: tool(["Start", "Starting", "Started", "a CoByte thread"], "thread-create"),
  cobyte_thread_list: tool(["List", "Listing", "Listed", "CoByte threads"], "thread-list"),
  cobyte_thread_read: tool(["Read", "Reading", "Read", "a CoByte thread"], "thread-read"),
  cobyte_thread_send: tool(["Send", "Sending", "Sent", "to a CoByte thread"], "thread-send"),
  cobyte_thread_wait: tool(["Wait", "Waiting", "Waited", "for a CoByte thread"], "thread-wait"),
  cobyte_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  cobyte_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  cobyte_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a CoByte thread"],
    "thread-interrupt",
  ),
  cobyte_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  cobyte_worktree_status: tool(
    ["Get", "Getting", "Got", "thread worktree status"],
    "worktree-status",
  ),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  cobyte_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  cobyte_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  cobyte_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  cobyte_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  cobyte_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  cobyte_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  cobyte_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  cobyte_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  cobyte_queue_reorder: tool(
    ["Reorder", "Reordering", "Reordered", "a queued run"],
    "queue-reorder",
  ),
  cobyte_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  cobyte_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  cobyte_pending_request_read: tool(
    ["Read", "Reading", "Read", "pending questions"],
    "question-read",
  ),
  cobyte_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  cobyte_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  cobyte_thread_configure: tool(
    ["Update", "Updating", "Updated", "thread configuration"],
    "thread-configure",
  ),
  cobyte_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  cobyte_thread_fork: tool(
    ["Fork", "Forking", "Requested a fork of", "this thread"],
    "thread-fork",
  ),
  cobyte_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  cobyte_thread_search: tool(
    ["Search", "Searching", "Searched", "thread content"],
    "thread-search",
  ),
  cobyte_thread_transfers: tool(
    ["Read", "Reading", "Read", "thread transfers"],
    "thread-transfers",
  ),
  cobyte_thread_organize: tool(
    ["Organize", "Organizing", "Organized", "a thread"],
    "thread-organize",
  ),
  cobyte_thread_update: tool(
    ["Update", "Updating", "Updated", "CoByte thread metadata"],
    "thread-update",
  ),
  cobyte_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  cobyte_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  cobyte_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  cobyte_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  cobyte_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  cobyte_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  cobyte_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  cobyte_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  cobyte_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  cobyte_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  cobyte_thread_launch: tool(
    ["Launch", "Launching", "Launched", "a project thread"],
    "thread-create",
  ),
  cobyte_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  cobyte_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  cobyte_project_create: tool(
    ["Register", "Registering", "Registered", "a project"],
    "project-create",
  ),
  cobyte_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  cobyte_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  cobyte_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  cobyte_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  cobyte_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  cobyte_thread_send_attachments: tool(
    ["Send", "Sending", "Sent", "attachments"],
    "attachment-send",
  ),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  cobyte_task_list: tool(["Manage", "Managing", "Managed", "the task list"], "task-list-update"),
  cobyte_task_list_read: tool(["Read", "Reading", "Read", "the task list"], "task-list-read"),
  cobyte_task_list_add: tool(
    ["Add to", "Adding to", "Added to", "the task list"],
    "task-list-update",
  ),
  cobyte_task_list_update: tool(
    ["Update", "Updating", "Updated", "the task list"],
    "task-list-update",
  ),
  cobyte_task_list_replace: tool(
    ["Replace", "Replacing", "Replaced", "the task list"],
    "task-list-update",
  ),
  cobyte_task_list_clear: tool(
    ["Clear", "Clearing", "Cleared", "the task list"],
    "task-list-update",
  ),
  cobyte_subtask_escalate: tool(
    ["Escalate", "Escalating", "Escalated", "a subtask"],
    "thread-send",
  ),
  cobyte_worktree_coordinate: tool(
    ["Coordinate", "Coordinating", "Coordinated", "shared worktree edits"],
    "worktree-status",
  ),
  cobyte_thread_move_to_no_project: tool(
    ["Move", "Moving", "Moved", "thread out of project"],
    "thread-update",
  ),
  cobyte_thread_move_to_project: tool(
    ["Move", "Moving", "Moved", "thread to a project"],
    "thread-update",
  ),
  cobyte_config_read: tool(
    ["Read", "Reading", "Read", "CoByte plugin configuration"],
    "environment-read",
  ),
  cobyte_plugin_set_enabled: tool(
    ["Toggle", "Toggling", "Toggled", "a CoByte plugin"],
    "environment-update",
  ),
  cobyte_plugin_config_patch: tool(
    ["Update", "Updating", "Updated", "CoByte plugin configuration"],
    "environment-update",
  ),
  cobyte_plugins_reload: tool(
    ["Reload", "Reloading", "Reloaded", "CoByte plugins"],
    "environment-update",
  ),
  cobyte_capabilities_catalog: tool(
    ["List", "Listing", "Listed", "CoByte control capabilities"],
    "capabilities",
  ),
  cobyte_settings_control: tool(
    ["Manage", "Managing", "Managed", "CoByte settings"],
    "environment-update",
  ),
  cobyte_plugin_action: tool(
    ["Run", "Running", "Ran", "a CoByte plugin action"],
    "environment-update",
  ),
  cobyte_ui_control: tool(
    ["Control", "Controlling", "Controlled", "the CoByte UI"],
    "environment-update",
  ),
  cobyte_system_control: tool(
    ["Control", "Controlling", "Controlled", "CoByte host system"],
    "environment-update",
  ),
  cobyte_coordinator_route: tool(
    ["Route", "Routing", "Routed", "coordinator execution"],
    "thread-configure",
  ),
};

export const COBYTE_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(COBYTE_MCP_TOOLS));

function normalizeCoByteMcpToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveCoByteMcpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseCoByteMcpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseCoByteMcpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseCoByteMcpToolName(value: string): string | null {
  const label = normalizeCoByteMcpToolLabel(value);
  if (Object.hasOwn(COBYTE_MCP_TOOLS, label)) return label;

  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined &&
      tool !== undefined &&
      COBYTE_MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? tool
      : null;
  }

  const namespaceMatch = /^(?<server>cobyte[-_]direct|cobyte)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(
    label,
  );
  if (namespaceMatch?.groups) {
    return namespaceMatch.groups.tool ?? null;
  }

  const prefixed = /^(?:mcp[-_]{1,2})?cobyte(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);
  const candidate = prefixed?.groups?.tool ?? label;
  if (Object.hasOwn(COBYTE_MCP_TOOLS, candidate)) return candidate;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^cobyte-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of Object.keys(COBYTE_MCP_TOOLS)) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function resolveCoByteMcpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveCoByteMcpToolName(toolName);
  return name !== null && Object.hasOwn(COBYTE_MCP_TOOLS, name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as SummaryInput)
    : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  cobyte_queue: (action) => `cobyte_queue_${action}`,
  cobyte_pending_request: (action) => `cobyte_pending_request_${action}`,
  cobyte_task_list: (action) => `cobyte_task_list_${action}`,
  cobyte_thread_transfer: (action) =>
    ({
      fork: "cobyte_thread_fork",
      merge_back: "cobyte_thread_merge_back",
      status: "cobyte_thread_transfers",
    })[action],
};

/** Tools whose presentation depends on which input fields a call sets. */
const INPUT_TOOLS: Readonly<Record<string, (input: SummaryInput) => string | undefined>> = {
  cobyte_thread_configure: ({ modelSelection, coordinator }) =>
    modelSelection === undefined && coordinator === undefined
      ? "cobyte_thread_configuration"
      : undefined,
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveCoByteMcpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): CoByteMcpToolDefinition | null {
  const name = toolName == null ? null : resolveCoByteMcpToolName(toolName);
  if (name === null || !Object.hasOwn(COBYTE_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  const action = fields?.action;
  const actionTool =
    (typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined) ??
    (fields ? INPUT_TOOLS[name]?.(fields) : undefined);
  return actionTool !== undefined && Object.hasOwn(COBYTE_MCP_TOOLS, actionTool)
    ? COBYTE_MCP_TOOLS[actionTool]!
    : COBYTE_MCP_TOOLS[name]!;
}

/** Tools whose summary depends on which fields a call sets. */
const ACTION_SUMMARIES: Readonly<
  Record<string, (input: SummaryInput) => CoByteMcpToolSummaryAction | undefined>
> = {
  schedule_task: ({ scheduledTaskId }) =>
    scheduledTaskId === undefined ? "schedule-create" : "schedule-update",
};

export function resolveCoByteMcpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): CoByteMcpToolSummaryAction | null {
  const definition = resolveCoByteMcpToolDefinition(toolName, input);
  if (definition === null) return null;
  const summarize = ACTION_SUMMARIES[resolveCoByteMcpToolName(toolName!) ?? ""];
  const fields = asSummaryInput(input);
  return (fields && summarize?.(fields)) ?? definition.summaryAction;
}

export function resolveCoByteMcpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): CoByteMcpToolPresentation | null {
  const definition = resolveCoByteMcpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "cobyte" };
}
