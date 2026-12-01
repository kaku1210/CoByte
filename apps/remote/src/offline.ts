const scope = new URL("./", location.href);
const workerPath = new URL("offline-worker.js", scope);
export async function clearOfflineShell() {
  if (!("serviceWorker" in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration(scope);
  if (
    reg &&
    [reg.active, reg.waiting, reg.installing].some((w) => w?.scriptURL === workerPath.href)
  )
    await reg.unregister();
  for (const name of await caches.keys())
    if (name.startsWith("cobyte-remote-shell-" + scope.pathname + "-")) await caches.delete(name);
}
export async function enableOfflineShell() {
  if ("serviceWorker" in navigator)
    await navigator.serviceWorker.register(workerPath, {
      scope: scope.href,
      updateViaCache: "none",
    });
}
