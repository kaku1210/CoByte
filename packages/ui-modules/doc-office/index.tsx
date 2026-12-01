import { documentMount } from "../../../apps/web/src/components/files/documentPluginMount";
import OpenXmlOfficeViewer from "../../../apps/web/src/components/files/OpenXmlOfficeViewer";

export const mount = documentMount((file) => {
  if (file.kind === "pdf") throw new Error("Unsupported Office document format.");
  return <OpenXmlOfficeViewer {...file} />;
});
