import { OrchestratorMcpEnvironmentTarget, OrchestratorMcpFailure } from "@cobyte/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostControlService from "../../../plugins/HostControlService.ts";
import * as PluginControlPlane from "../../../plugins/PluginControlPlane.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ApprovalSummarySchema = Schema.Struct({
  requestId: Schema.String,
  kind: Schema.Literals([
    "plugin-toggle",
    "plugin-config-patch",
    "local-plugin-enable",
    "host-settings-patch",
    "client-settings-patch",
    "provider-mutation",
    "legacy-import",
    "config-sync",
    "system-action",
  ]),
  pluginId: Schema.String,
  riskLevel: Schema.Literals(["high"]),
  reasons: Schema.Array(Schema.String),
  summary: Schema.String,
  diffPreview: Schema.Struct({
    before: Schema.Unknown,
    after: Schema.Unknown,
  }),
  status: Schema.Literals(["pending", "approved", "rejected", "expired"]),
  createdAt: Schema.String,
  expiresAt: Schema.String,
  resolvedAt: Schema.optionalKey(Schema.String),
  resolutionNote: Schema.optionalKey(Schema.String),
});

const PluginSummarySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  revision: Schema.Int,
  execution: Schema.String,
  trust: Schema.String,
  status: Schema.Literals(["active", "degraded", "disabled"]),
  enabled: Schema.Boolean,
  approved: Schema.Boolean,
  config: Schema.Record(Schema.String, Schema.Unknown),
  sourcePath: Schema.optionalKey(Schema.String),
});

const ConfigDiagnosticSchema = Schema.Struct({
  filePath: Schema.String,
  pluginId: Schema.optionalKey(Schema.String),
  message: Schema.String,
  observedAt: Schema.String,
});

const ReloadDiagnosticSchema = Schema.Struct({
  pluginId: Schema.String,
  tag: Schema.String,
  file: Schema.String,
  line: Schema.Int,
  column: Schema.Int,
  message: Schema.String,
});

const HostActionOutcomeSchema = Schema.Struct({
  status: Schema.Literals(["ok", "applied", "approval_required"]),
  applied: Schema.Boolean,
  data: Schema.optionalKey(Schema.Unknown),
  approval: Schema.optionalKey(ApprovalSummarySchema),
  message: Schema.optionalKey(Schema.String),
});

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PluginControlPlane.PluginControlPlane,
    HostControlService.HostControlService,
  ],
};

const CoByteConfigReadTool = Tool.make("cobyte_config_read", {
  ...shared,
  description:
    "Read CoByte plugins.yml path, default ~/.cobyte/plugins path, active revision, every plugin's enabled/status/config, current Egress Guard firewall policy, recent hot-reload diagnostics, and pending human approval requests. Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    pluginConfigPath: Schema.String,
    pluginsDir: Schema.String,
    mtimeMs: Schema.Number,
    activeRevision: Schema.Int,
    plugins: Schema.Array(PluginSummarySchema),
    egressPolicy: Schema.Struct({
      mode: Schema.Literals(["strict", "audit-only"]),
      allowedHosts: Schema.Array(Schema.String),
      allowLoopbackHosts: Schema.Array(Schema.String),
      deniedDomains: Schema.Array(Schema.String),
      allowUdp: Schema.Boolean,
    }),
    lastConfigDiagnostic: Schema.optionalKey(ConfigDiagnosticSchema),
    lastReloadDiagnostic: Schema.optionalKey(ReloadDiagnosticSchema),
    approvals: Schema.Array(ApprovalSummarySchema),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const MutationResultSchema = Schema.Struct({
  status: Schema.Literals(["applied", "approval_required"]),
  pluginId: Schema.String,
  applied: Schema.Boolean,
  enabled: Schema.optionalKey(Schema.Boolean),
  pluginStatus: Schema.optionalKey(Schema.Literals(["active", "degraded", "disabled"])),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  activeRevision: Schema.optionalKey(Schema.Int),
  mtimeMs: Schema.optionalKey(Schema.Number),
  approval: Schema.optionalKey(ApprovalSummarySchema),
  message: Schema.optionalKey(Schema.String),
});

const CoBytePluginSetEnabledTool = Tool.make("cobyte_plugin_set_enabled", {
  ...shared,
  description:
    "Enable or disable a CoByte plugin and hot-reload immediately via plugins.yml. Normal plugins apply right away. Disabling builtin.egress-guard or enabling an unapproved local plugin requires human approval. Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    pluginId: Schema.String.check(Schema.isMinLength(1)),
    enabled: Schema.Boolean,
    expectedMtimeMs: Schema.optionalKey(Schema.Number),
  }),
  success: MutationResultSchema,
}).annotate(Tool.Destructive, true);

const CoBytePluginConfigPatchTool = Tool.make("cobyte_plugin_config_patch", {
  ...shared,
  description:
    "Patch a CoByte plugin's declarative config in plugins.yml with schema validation and immediate hot-reload. Plaintext secrets are forbidden. Firewall relaxations/mode changes and sensitive permission expansions return approval_required for human review. Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    pluginId: Schema.String.check(Schema.isMinLength(1)),
    patch: Schema.Record(Schema.String, Schema.Unknown),
    expectedMtimeMs: Schema.optionalKey(Schema.Number),
  }),
  success: MutationResultSchema,
}).annotate(Tool.Destructive, true);

const CoBytePluginsReloadTool = Tool.make("cobyte_plugins_reload", {
  ...shared,
  description:
    "Re-read CoByte plugins.yml and scan default ~/.cobyte/plugins directory for immediate hot-reload, returning activeRevision or exact file/line/column diagnostics if compilation or config validation failed. Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    status: Schema.Literals(["reloaded", "skipped-unchanged", "kept-previous-on-error"]),
    previousRevision: Schema.Int,
    activeRevision: Schema.Int,
    mtimeMs: Schema.Number,
    pluginCount: Schema.Int,
    configDiagnostic: Schema.optionalKey(ConfigDiagnosticSchema),
    reloadDiagnostic: Schema.optionalKey(ReloadDiagnosticSchema),
  }),
}).annotate(Tool.Destructive, false);

const CoByteCapabilitiesCatalogTool = Tool.make("cobyte_capabilities_catalog", {
  ...shared,
  description:
    "List every CoByte AI control domain, MCP tool, action, risk tier (read-only/low-risk/high-risk), approval policy, live host service availability, active plugin revision, and pending approvals count. Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: Schema.Struct({
    version: Schema.Literal("1.0"),
    policy: Schema.Struct({
      lowRisk: Schema.String,
      highRisk: Schema.String,
      secrets: Schema.String,
    }),
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        domain: Schema.String,
        riskTier: Schema.Literals(["read-only", "low-risk", "mixed", "high-risk"]),
        actions: Schema.Array(
          Schema.Struct({
            action: Schema.String,
            risk: Schema.Literals(["read-only", "low-risk", "high-risk", "conditional"]),
            description: Schema.String,
          }),
        ),
      }),
    ),
    services: Schema.Struct({
      pluginControlPlane: Schema.Boolean,
      serverSettings: Schema.Boolean,
      keybindings: Schema.Boolean,
      hostResources: Schema.Boolean,
      storageCleanup: Schema.Boolean,
      databaseStorage: Schema.Boolean,
      externalTunnel: Schema.Boolean,
      externalLauncher: Schema.Boolean,
      terminalManager: Schema.Boolean,
    }),
    activeRevision: Schema.Int,
    pendingApprovalsCount: Schema.Int,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const CoByteSettingsControlTool = Tool.make("cobyte_settings_control", {
  ...shared,
  description:
    "Read redacted CoByte ServerSettings, ClientSettings (desktop/web UI preferences), keybindings, and available editors, or apply tiered updates: low-risk server/client settings, set_external_compaction, and keybinding upserts/removals apply directly; high-risk server/client settings (providers, models, load balancing, tunnel, sharing, device, browser, runtime mode, scripts, observability, SnapShot capture) and update_provider require human approval across connected devices. Plaintext secrets are always forbidden. Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      "read",
      "read_client_settings",
      "patch_settings",
      "patch_client_settings",
      "upsert_keybinding",
      "remove_keybinding",
      "set_external_compaction",
      "update_provider",
    ]),
    patch: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    rule: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    mutation: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    instanceId: Schema.optionalKey(Schema.String),
    externalCompaction: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  success: HostActionOutcomeSchema,
}).annotate(Tool.Destructive, true);

const CoBytePluginActionTool = Tool.make("cobyte_plugin_action", {
  ...shared,
  description:
    "Execute CoByte plugin and portable config import/export/sync actions: egress_audit, egress_proof, legacy_scan, legacy_import (approval required), config_sync_export_bundle (single-file JSON export), config_sync_inspect_bundle (inspect single-file JSON with suggested local provider mappings for conversational import), config_sync_status, config_sync_preview_export, config_sync_pull_inspect, config_sync_configure, config_sync_push (approval required), config_sync_apply_import (apply from filePath/bundle/bundleJson or Git repo with provider mappings; approval required), invoke, or scaffold_local_plugin. Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      "egress_proof",
      "egress_audit",
      "legacy_scan",
      "legacy_import",
      "invoke",
      "scaffold_local_plugin",
      "config_sync_status",
      "config_sync_configure",
      "config_sync_preview_export",
      "config_sync_export_bundle",
      "config_sync_inspect_bundle",
      "config_sync_push",
      "config_sync_pull_inspect",
      "config_sync_apply_import",
    ]),
    pluginId: Schema.optionalKey(Schema.String),
    method: Schema.optionalKey(Schema.String),
    payload: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    customSourceDir: Schema.optionalKey(Schema.String),
    sourceBaseDir: Schema.optionalKey(Schema.String),
    sourceBrand: Schema.optionalKey(Schema.Literals(["bytedock", "t3-plus", "t3", "custom"])),
    categories: Schema.optionalKey(Schema.Array(Schema.String)),
    overwrite: Schema.optionalKey(Schema.Boolean),
    deferLockedStateDb: Schema.optionalKey(Schema.Boolean),
    displayName: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int),
  }),
  success: HostActionOutcomeSchema,
}).annotate(Tool.Destructive, true);

const CoByteUiControlTool = Tool.make("cobyte_ui_control", {
  ...shared,
  description:
    "Control CoByte Web/Desktop UI in real time via the control-plane event bus: open/close CoByte Control Center ('plugins', 'xray', 'bots', 'sync', or 'import' tab), open/close the right plugin dock panel with a validated 12-primitive JsonNode, navigate to a safe internal '/' route, or display a notification banner. Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      "open_control_center",
      "close_control_center",
      "open_dock_panel",
      "close_dock_panel",
      "navigate",
      "notify",
    ]),
    tab: Schema.optionalKey(Schema.Literals(["plugins", "xray", "bots", "sync", "import"])),
    pluginId: Schema.optionalKey(Schema.String),
    node: Schema.optionalKey(Schema.Unknown),
    path: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
    level: Schema.optionalKey(Schema.Literals(["info", "success", "warning", "error"])),
  }),
  success: HostActionOutcomeSchema,
}).annotate(Tool.Destructive, false);

const CoByteSystemControlTool = Tool.make("cobyte_system_control", {
  ...shared,
  description:
    "Inspect and control CoByte host system capabilities: status (CPU/RAM, storage cleanup report, DB storage, external tunnel, editors, Quick Local Update & Electron desktop shell status), open_editor (low-risk direct launch), quick_local_update (operation: 'status' read-only, 'check' low-risk, 'configure' / 'install' high-risk with human approval), desktop_shell_control (operation: 'status' read-only, 'configure' or 'relaunch' high-risk with human approval for Electron shell settings such as updateChannel, serverExposureMode, tailscaleServe, wslBackend, localEnvironmentEnabled), or other high-risk host actions requiring human approval (storage_cleanup, database_reclaim, tunnel_action, terminal_open, terminal_write, terminal_close). Pass environmentId to target a linked machine.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals([
      "status",
      "open_editor",
      "quick_local_update",
      "desktop_shell_control",
      "storage_cleanup",
      "database_reclaim",
      "tunnel_action",
      "terminal_open",
      "terminal_write",
      "terminal_close",
    ]),
    payload: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  success: HostActionOutcomeSchema,
}).annotate(Tool.Destructive, true);

const CoByteCoordinatorRouteTool = Tool.make("cobyte_coordinator_route", {
  ...shared,
  description:
    "Coordinator auto-routing and AI Review control: select execution route (select_route), hand off a bounded stage (handoff_stage), return to resident main model (return_to_main), or run AI Review in both ordinary chat and coordinator mode (get_review_state, update_review_policy, dispatch_review, record_review).",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "select_route",
      "handoff_stage",
      "return_to_main",
      "record_review",
      "dispatch_review",
      "update_review_policy",
      "get_review_state",
    ]),
    route: Schema.optionalKey(
      Schema.Literals(["direct", "model_relay", "background_split", "split_and_relay"]),
    ),
    rationale: Schema.optionalKey(Schema.String),
    trigger: Schema.optionalKey(
      Schema.Literals([
        "initial_turn",
        "new_branch",
        "assumption_invalidated",
        "check_failed",
        "stage_completed",
        "user_switch",
      ]),
    ),
    stageId: Schema.optionalKey(Schema.String),
    prompt: Schema.optionalKey(Schema.String),
    providerInstanceId: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
    referencedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
    reviewPhase: Schema.optionalKey(Schema.Literals(["plan", "design", "delivery"])),
    reviewTrigger: Schema.optionalKey(Schema.Literals(["policy", "explicit_user_once"])),
    reviewMethod: Schema.optionalKey(Schema.Literals(["single_turn", "deep"])),
    planReview: Schema.optionalKey(Schema.Literals(["auto", "off", "single_turn", "deep"])),
    deliveryReview: Schema.optionalKey(Schema.Literals(["auto", "off", "single_turn", "deep"])),
    reviewScope: Schema.optionalKey(Schema.Literals(["task", "thread"])),
    oneTimeOverride: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({
          stage: Schema.Literals(["design", "delivery"]),
          method: Schema.optionalKey(Schema.NullOr(Schema.Literals(["single_turn", "deep"]))),
          artifactScope: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
    artifactScope: Schema.optionalKey(Schema.String),
    artifactVersion: Schema.optionalKey(Schema.String),
    currentArtifactFingerprint: Schema.optionalKey(Schema.String),
    question: Schema.optionalKey(Schema.String),
    criteria: Schema.optionalKey(Schema.Array(Schema.String)),
    evidence: Schema.optionalKey(Schema.Array(Schema.String)),
    verification: Schema.optionalKey(Schema.Array(Schema.String)),
    missingEvidence: Schema.optionalKey(Schema.Array(Schema.String)),
    limitations: Schema.optionalKey(Schema.Array(Schema.String)),
    dependencyVersions: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    resolvedBindingRevision: Schema.optionalKey(Schema.String),
    protocolRevision: Schema.optionalKey(Schema.String),
    isSmallVerifiedChange: Schema.optionalKey(Schema.Boolean),
    hasMaterialRisk: Schema.optionalKey(Schema.Boolean),
    packetSelfContained: Schema.optionalKey(Schema.Boolean),
    needsWorkspaceInspection: Schema.optionalKey(Schema.Boolean),
    userAuthorizedRepair: Schema.optionalKey(Schema.Boolean),
    authorizedRepairScope: Schema.optionalKey(Schema.Array(Schema.String)),
    manualHandoff: Schema.optionalKey(Schema.Boolean),
    manualHandoffVerifiedOrigin: Schema.optionalKey(Schema.Boolean),
    reviewStatus: Schema.optionalKey(
      Schema.Literals([
        "pending",
        "passed",
        "changes_requested",
        "needs_evidence",
        "blocked",
        "failed",
        "cancelled",
        "stale",
      ]),
    ),
    summary: Schema.optionalKey(Schema.String),
    findings: Schema.optionalKey(Schema.Array(Schema.String)),
    budgetConstraint: Schema.optionalKey(Schema.String),
    deadlineConstraint: Schema.optionalKey(Schema.String),
    reviewRunId: Schema.optionalKey(Schema.String),
    clientLocale: Schema.optionalKey(Schema.String),
    clientRequestId: Schema.optionalKey(Schema.String),
    expectedPolicyVersion: Schema.optionalKey(Schema.Int),
    forceRerun: Schema.optionalKey(Schema.Boolean),
  }),
  success: HostActionOutcomeSchema,
}).annotate(Tool.Destructive, false);

export const CoByteControlToolkit = Toolkit.make(
  CoByteConfigReadTool,
  CoBytePluginSetEnabledTool,
  CoBytePluginConfigPatchTool,
  CoBytePluginsReloadTool,
  CoByteCapabilitiesCatalogTool,
  CoByteSettingsControlTool,
  CoBytePluginActionTool,
  CoByteUiControlTool,
  CoByteSystemControlTool,
  CoByteCoordinatorRouteTool,
);
