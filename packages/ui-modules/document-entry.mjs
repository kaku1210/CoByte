// This verified bootstrap resolves the viewer relative to its installed version.
export function mount(container, context) {
  let disposed = false;
  let unmount;
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = context.resolveAssetUrl("viewer.css");
  container.append(stylesheet);
  const target = document.createElement("div");
  target.className = "flex min-h-0 flex-1 flex-col";
  container.append(target);
  void import(context.resolveAssetUrl("viewer.mjs"))
    .then((viewer) => {
      if (!disposed) unmount = viewer.mount(target, context);
    })
    .catch((error) => {
      if (!disposed) {
        target.setAttribute("role", "alert");
        target.textContent = String(error);
      }
    });
  return () => {
    disposed = true;
    unmount?.();
    stylesheet.remove();
    target.remove();
  };
}
