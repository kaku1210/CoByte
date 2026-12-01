import type { ComponentProps } from "react";
import type { DocumentPluginPreview } from "../src/components/files/DocumentPluginPreview";
import OpenXmlOfficeViewer from "../src/components/files/OpenXmlOfficeViewer";
import PdfViewer from "../src/components/files/PdfViewer";

// Viewer behavior tests run the installed engines in the test bundle so PDF workers and
// slow Office layout can be instrumented independently of the plugin installation tests.
export function InstalledDocumentViewer(props: ComponentProps<typeof DocumentPluginPreview>) {
  const { file } = props;
  if (file.kind !== "pdf") return <OpenXmlOfficeViewer {...file} />;
  return (
    <PdfViewer
      src={file.src}
      title={file.name}
      positionKey={file.positionKey}
      initialView={file.initialView}
      {...(props.onViewChange ? { onViewChange: props.onViewChange } : {})}
      onOpenLink={(url, event) => {
        void props.onOpenLink?.(url, { event });
      }}
      actions={props.actions}
    />
  );
}
