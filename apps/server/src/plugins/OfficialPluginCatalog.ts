import * as Kernel from "@cobyte/plugin-kernel";

export function isAuthenticInstallation(root: string, expectedDigest: string | undefined): boolean {
  if (!expectedDigest) return false;
  try {
    return Kernel.installedTreeDigest(root) === expectedDigest;
  } catch {
    return false;
  }
}
