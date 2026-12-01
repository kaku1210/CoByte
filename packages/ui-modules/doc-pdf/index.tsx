import { documentMount } from "../../../apps/web/src/components/files/documentPluginMount";
import PdfViewer from "../../../apps/web/src/components/files/PdfViewer";

export const mount = documentMount((file, context) => {
  if (file.kind !== "pdf") throw new Error("Unsupported PDF document format.");
  return (
    <PdfViewer
      src={file.src}
      title={file.name}
      positionKey={file.positionKey}
      initialView={file.initialView}
      onViewChange={(view) => {
        void context.invokeRpc("document.view", view);
      }}
      onOpenLink={(url, { metaKey, ctrlKey, button }) => {
        void context.invokeRpc("document.openLink", { url, event: { metaKey, ctrlKey, button } });
      }}
    />
  );
});
