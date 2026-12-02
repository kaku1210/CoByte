/** Keep extending a text selection when Chromium stops autoscrolling above the shadow editor. */
export function installFileSelectionScroll(root: HTMLElement): () => void {
  let endDrag: (() => void) | undefined;
  const press = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.button !== 0 || event.altKey) return;
    const path = event.composedPath();
    const content = path.find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.hasAttribute("data-content") && node.isContentEditable,
    );
    const viewport = path.find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.classList.contains("file-preview-virtualizer"),
    );
    const shadow = content?.getRootNode();
    if (
      !content ||
      !viewport ||
      !(shadow instanceof ShadowRoot) ||
      !document.caretPositionFromPoint
    ) {
      return;
    }

    endDrag?.();
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    let frame = 0;
    let x = event.clientX;
    let y = event.clientY;
    let previousTime = 0;
    let previousTop = viewport.scrollTop;
    const scroll = (now: number) => {
      frame = 0;
      const rect = viewport.getBoundingClientRect();
      const distance = rect.top - y;
      if (distance <= 0 || viewport.scrollTop <= 0) return;

      // Credit any scrolling the browser already performed between frames.
      const step = (Math.min(distance, 60) * Math.min(now - previousTime, 32)) / 16;
      viewport.scrollTop = Math.min(viewport.scrollTop, previousTop - step);
      previousTop = viewport.scrollTop;
      previousTime = now;
      const caret = document.caretPositionFromPoint(x, rect.top + 2, { shadowRoots: [shadow] });
      const selection = document.getSelection();
      if (caret && selection?.rangeCount && content.contains(caret.offsetNode)) {
        selection.extend(caret.offsetNode, caret.offset);
      }
      frame = requestAnimationFrame(scroll);
    };
    const stop = () => {
      listeners.abort();
      cancelAnimationFrame(frame);
      endDrag = undefined;
    };
    endDrag = stop;
    window.addEventListener(
      "pointermove",
      (next) => {
        if (next.pointerId !== event.pointerId) return;
        if ((next.buttons & 1) === 0) return stop();
        x = next.clientX;
        y = next.clientY;
        if (!frame && y < viewport.getBoundingClientRect().top && viewport.scrollTop > 0) {
          previousTime = performance.now();
          previousTop = viewport.scrollTop;
          frame = requestAnimationFrame(scroll);
        }
      },
      options,
    );
    window.addEventListener("pointerup", stop, options);
    window.addEventListener("pointercancel", stop, options);
    window.addEventListener("blur", stop, { signal: listeners.signal });
  };
  root.addEventListener("pointerdown", press, true);
  return () => {
    root.removeEventListener("pointerdown", press, true);
    endDrag?.();
  };
}
