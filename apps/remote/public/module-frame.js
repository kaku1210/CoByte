// A verified, self-contained module receives only its own DOM in an opaque origin.
let nonce;
addEventListener("message", async (event) => {
  if (event.source !== parent || event.origin !== new URL(location.href).origin) return;
  const message = event.data;
  if (message?.type === "init" && typeof message.nonce === "string" && !nonce) {
    nonce = message.nonce;
    parent.postMessage({ type: "ready", nonce }, event.origin);
  } else if (
    nonce &&
    message?.nonce === nonce &&
    message.type === "mount" &&
    message.bytes instanceof Uint8Array
  ) {
    const url = URL.createObjectURL(new Blob([message.bytes], { type: "text/javascript" }));
    try {
      const module = await import(url);
      await module.mount(document.querySelector("main"));
    } catch {
      document.querySelector("main").textContent = "The verified module could not be opened.";
    } finally {
      URL.revokeObjectURL(url);
    }
  }
});
