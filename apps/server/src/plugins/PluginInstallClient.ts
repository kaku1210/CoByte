import { isLocalLoopbackHost } from "@cobyte/shared/hostClassification";
import * as Context from "effect/Context";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import { INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT } from "../auth/EnvironmentAuth.ts";
import { deriveAuthClientMetadata } from "../auth/utils.ts";

/** Installed plugins can load server code. Evaluate this once on the authenticated upgrade. */
export const CanInstallCatalogPlugin = Context.Reference<boolean>(
  "cobyte/plugins/CanInstallCatalogPlugin",
  {
    defaultValue: () => false,
  },
);

export function isLocalPluginInstallClient(
  request: HttpServerRequest.HttpServerRequest,
  hostname: string,
  subject: string,
): boolean {
  if (
    ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"].some(
      (name) => request.headers[name] !== undefined,
    )
  )
    return false;
  // The local desktop launcher also bootstraps its own WSL2 backend over the VM adapter.
  if (subject === "desktop-bootstrap") return true;
  const ip = deriveAuthClientMetadata({ request }).ipAddress;
  if (!ip || !isLocalLoopbackHost(ip) || !isLocalLoopbackHost(hostname)) return false;
  return subject === INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT || subject === "one-time-token";
}
