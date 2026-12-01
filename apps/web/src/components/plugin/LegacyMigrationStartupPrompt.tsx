import { useAtomValue } from "@effect/atom-react";
import { isScratchProject } from "@cobyte/client-runtime/state/projects";
import { createEnvironmentRpcCommand } from "@cobyte/client-runtime/state/runtime";
import { WS_METHODS } from "@cobyte/contracts";
import { AsyncResult } from "effect/reactivity";
import { T } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useAllEnvironmentShellsBootstrapped, useProjects } from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useAtomCommand } from "../../state/use-atom-command";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import {
  LegacyMigrationPanel,
  pickBestLegacySource,
  type LegacyScanPayload,
} from "./LegacyMigrationPanel";

const LEGACY_MIGRATION_PROMPT_DISMISSED_KEY = "cobyte:legacy-migration-startup-dismissed:v1";

const startupLegacyScanCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "cobyte:legacy-importer:startup-scan",
  tag: WS_METHODS.pluginsInvoke,
});

function readDismissedFlag(): boolean {
  try {
    return window.localStorage.getItem(LEGACY_MIGRATION_PROMPT_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDismissedFlag(): void {
  try {
    window.localStorage.setItem(LEGACY_MIGRATION_PROMPT_DISMISSED_KEY, "1");
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/**
 * Automatically checks for local ByteDock (`~/.bytedock`), T3 Code Plus (`~/.t3-plus`), or
 * T3 Code (`~/.t3`) installations when CoByte opens with an empty workspace, offering one-click
 * migration into CoByte before the default project onboarding flow.
 */
export function LegacyMigrationStartupPrompt() {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const projects = useProjects();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const runScan = useAtomCommand(startupLegacyScanCommand);

  const [dismissed, setDismissed] = useState<boolean>(readDismissedFlag);
  const [scanPayload, setScanPayload] = useState<LegacyScanPayload | null>(null);
  const [open, setOpen] = useState(false);
  const probedEnvironmentIdRef = useRef<string | null>(null);

  const nonScratchProjectCount = projects.filter(
    (project) =>
      project.archivedAt == null &&
      !isScratchProject(project, scratchWorkspaceRootFor(project.environmentId)),
  ).length;

  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- probes local ByteDock / T3 Code Plus / T3 Code sources once on fresh startup so users can migrate with one click instead of the default project import flow
  useEffect(() => {
    if (dismissed || !environmentId || !bootstrapped) return;
    if (nonScratchProjectCount > 0) return;
    if (probedEnvironmentIdRef.current === environmentId) return;
    probedEnvironmentIdRef.current = environmentId;

    let cancelled = false;
    void (async () => {
      const res = await runScan({
        environmentId,
        input: {
          pluginId: "builtin.legacy-importer",
          method: "scan",
          payload: {},
        },
      });
      if (cancelled) return;
      if (!AsyncResult.isSuccess(res) || !res.value.result) return;
      const payload = res.value.result as LegacyScanPayload;
      if (payload.hasImportReceipt) return;
      const best = pickBestLegacySource(payload.sources ?? []);
      if (!best) return;
      const hasMigratableContent =
        (best.projectCount ?? 0) > 0 ||
        (best.threadCount ?? 0) > 0 ||
        best.categories.some(
          (cat) =>
            (cat.category === "acpRuntime" ||
              cat.category === "providerAuth" ||
              cat.category === "antigravitySessions") &&
            cat.available,
        );
      if (!hasMigratableContent) return;
      setScanPayload(payload);
      setOpen(true);
    })();

    return () => {
      cancelled = true;
    };
  }, [bootstrapped, dismissed, environmentId, nonScratchProjectCount, runScan]);

  if (!open || !scanPayload || nonScratchProjectCount > 0) {
    return null;
  }

  const handleDismiss = () => {
    writeDismissedFlag();
    setDismissed(true);
    setOpen(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleDismiss();
      }}
    >
      <DialogPopup
        data-cobyte-startup-migration="true"
        className="max-h-[85dvh] overflow-hidden sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2 pr-8">
              <ShieldCheckIcon className="size-4 shrink-0 text-primary" />
              <T>Detected Existing ByteDock / T3 Code Plus / T3 Code Data</T>
            </span>
          </DialogTitle>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
          <p className="text-xs text-foreground">
            <T>
              Migrate your projects, threads, settings, usage history, and Antigravity ACP runtime
              into CoByte with one click, skipping the default project import setup.
            </T>
          </p>
          <LegacyMigrationPanel
            environmentId={environmentId}
            active={open}
            mode="startup"
            initialScan={scanPayload}
            onSkip={handleDismiss}
            onImportFinished={(result) => {
              if (!result.restartRequired) {
                handleDismiss();
              }
            }}
          />
        </div>
      </DialogPopup>
    </Dialog>
  );
}
