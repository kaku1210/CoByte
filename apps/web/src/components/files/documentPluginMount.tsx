import type {
  UiModuleClientExport,
  UiModuleMountContext,
} from "@cobyte/plugin-ui-renderer/moduleProtocol";
import { GTProvider, initializeGTSPA } from "gt-react";
import { createRoot } from "react-dom/client";
import type { ComponentProps, ReactNode } from "react";
import { setActiveLocale } from "~/i18n/messages";
import { TooltipProvider } from "~/components/ui/tooltip";
import type { DocumentPluginFile } from "./DocumentPluginPreview";

/** Standalone root for signed document modules on desktop and mobile web hosts. */
export function documentMount(
  render: (file: DocumentPluginFile, context: UiModuleMountContext) => ReactNode,
): UiModuleClientExport["mount"] {
  return (container, context) => {
    if (!(container instanceof HTMLElement)) throw new Error("Missing document view container.");
    const root = createRoot(container);
    let disposed = false;
    void (async () => {
      const { file, translations } = (await context.invokeRpc("document.open")) as {
        file: DocumentPluginFile;
        translations?: ComponentProps<typeof GTProvider>["translations"];
      };
      if (disposed) return;
      const locale = context.host.locale;
      await initializeGTSPA({
        defaultLocale: "en",
        locale,
        locales: [...new Set(["en", locale])],
        loadTranslations: async (language) => translations?.[language] ?? {},
      });
      if (disposed) return;
      setActiveLocale(locale);
      root.render(
        <GTProvider locale={locale} translations={translations ?? {}}>
          <TooltipProvider>{render(file, context)}</TooltipProvider>
        </GTProvider>,
      );
    })().catch((cause: unknown) => {
      if (!disposed) root.render(<p role="alert">{String(cause)}</p>);
    });
    return () => {
      disposed = true;
      root.unmount();
    };
  };
}
