// Narrow compatibility shim for strict-seam server.ts and legacy CloudLink.ts; canonical helper lives in ../service/updateHandoff.ts.
export {
  desktopUpdateRestartPending,
  pendingServiceUpdateExists,
  pendingUpdateHandoffExists,
} from "../service/updateHandoff.ts";
