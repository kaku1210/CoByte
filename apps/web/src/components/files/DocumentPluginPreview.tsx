import { useAtomValue } from "@effect/atom-react";
import { WS_METHODS } from "@cobyte/contracts";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@cobyte/client-runtime/state/runtime";
import type { UiModuleManifest } from "@cobyte/plugin-ui-renderer/moduleProtocol";
import { isTrustedFirstPartyUiModule } from "@cobyte/plugin-ui-renderer/moduleProtocol";
import { AsyncResult } from "effect/reactivity";
import { getTranslationsSnapshot, useGT, useLocale } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useStableCallback } from "~/hooks/useStableCallback";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { PluginModuleHost } from "../plugin/PluginModuleHost";
import { usePluginSlotState } from "../plugin/PluginSlotStore";
import { FileSurfaceLoading } from "./fileSurfaceChrome";
import type { PdfViewState } from "./PdfViewer";

export type DocumentPluginFile =
  | {
      readonly kind: "docx" | "xlsx" | "pptx";
      readonly src: string;
      readonly name: string;
      readonly sizeBytes?: number;
    }
  | {
      readonly kind: "pdf";
      readonly src: string;
      readonly name: string;
      readonly positionKey: string;
      readonly initialView: PdfViewState;
    };

const invokeCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "document-preview:plugins:invoke",
  tag: WS_METHODS.pluginsInvoke,
});

interface InstalledPlugin {
  readonly id: string;
  readonly status: string;
  readonly trust: UiModuleManifest["trust"];
  readonly version: string;
  readonly clientAssets?: UiModuleManifest["assets"];
}

type Availability =
  | { kind: "loading" | "available" | "disabled" }
  | { kind: "active"; manifest: UiModuleManifest }
  | { kind: "error"; message: string };

export function DocumentPluginPreview(props: {
  readonly file: DocumentPluginFile;
  readonly actions?: ReactNode;
  readonly onViewChange?: (view: PdfViewState) => void;
  readonly onOpenLink?: (
    url: string,
    options: { event: { metaKey: boolean; ctrlKey: boolean; button: number } },
  ) => Promise<void>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const invoke = useAtomCommand(invokeCommand);
  const { configRevision } = usePluginSlotState();
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<Availability>({ kind: "loading" });
  const pluginId = props.file.kind === "pdf" ? "official.doc-pdf" : "official.doc-office";
  const pluginName = props.file.kind === "pdf" ? "PDF" : "Office";
  const registryError = gt("Failed to load CoByte plugin registry.");
  const controlPlane = useStableCallback(
    async (method: string, payload: { pluginId?: string; enabled?: boolean }) => {
      if (!environmentId) throw new Error(gt("No connected CoByte server environment."));
      const result = await invoke({
        environmentId,
        input: { pluginId: "builtin.control-plane", method, payload },
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
      if (!AsyncResult.isSuccess(result)) throw new Error(registryError);
      return result.value.result;
    },
  );
  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- synchronize this preview with installed plugins and hot reloads from its server.
  useEffect(() => {
    let disposed = false;
    void controlPlane("getState", {})
      .then((raw) => {
        if (disposed) return;
        const entry = (raw as { plugins: InstalledPlugin[] }).plugins.find(
          (plugin) => plugin.id === pluginId,
        );
        if (!entry || entry.status === "disabled") {
          setState({ kind: entry ? "disabled" : "available" });
        } else if (
          entry.status === "active" &&
          isTrustedFirstPartyUiModule(entry.trust) &&
          entry.clientAssets?.some((asset) => asset.path === "index.mjs")
        ) {
          setState({
            kind: "active",
            manifest: {
              pluginId,
              version: entry.version,
              trust: entry.trust,
              surfaces: ["desktop-web", "mobile-pwa"],
              entryPath: "index.mjs",
              assets: entry.clientAssets,
            },
          });
        } else {
          throw new Error(registryError);
        }
      })
      .catch((cause: unknown) => {
        if (!disposed) setState({ kind: "error", message: String(cause) });
      });
    return () => {
      disposed = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A reconnect, install retry or server revision invalidates the last availability result.
  }, [environmentId, pluginId, retry, configRevision, controlPlane, registryError]);

  const onInvokeRpc = useStableCallback(async (method: string, payload?: unknown) => {
    if (method === "document.open")
      return { file: props.file, translations: await getTranslationsSnapshot(locale) };
    if (method === "document.view" && props.onViewChange)
      return props.onViewChange(payload as PdfViewState);
    if (method === "document.openLink" && props.onOpenLink) {
      const { url, event } = payload as {
        url: string;
        event: { metaKey: boolean; ctrlKey: boolean; button: number };
      };
      return props.onOpenLink(url, { event });
    }
    throw new Error(`Unknown document command "${method}".`);
  });
  const activate = async () => {
    const disabled = state.kind === "disabled";
    setState({ kind: "loading" });
    try {
      await controlPlane(disabled ? "setEnabled" : "installCatalogPlugin", {
        pluginId,
        ...(disabled ? { enabled: true } : {}),
      });
      setRetry((value) => value + 1);
    } catch (cause) {
      setState({ kind: "error", message: String(cause) });
    }
  };
  return (
    <>
      {props.actions}
      {state.kind === "active" ? (
        <PluginModuleHost
          manifest={state.manifest}
          title={props.file.name}
          locale={locale}
          onInvokeRpc={onInvokeRpc}
          className="flex min-h-0 flex-1 flex-col [&>div]:flex [&>div]:min-h-0 [&>div]:flex-1 [&>div]:flex-col"
        />
      ) : state.kind === "loading" ? (
        <FileSurfaceLoading />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2">
          {state.kind === "error" ? (
            <>
              <p role="alert">{state.message}</p>
              <Button onClick={() => setRetry((value) => value + 1)}>{gt("Retry")}</Button>
            </>
          ) : (
            <Button onClick={() => void activate()}>
              {state.kind === "disabled"
                ? gt("Enable the {name} document viewer", { name: pluginName })
                : gt("Install the {name} document viewer", { name: pluginName })}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
