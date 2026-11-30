"use strict";
// Bundled official adapter for built-in browser preview capabilities (Wave 2 thin adapter).
module.exports = {
  id: "official.preview",
  activate(ctx) {
    if (typeof ctx?.registerCommand === "function") {
      ctx.registerCommand("official.preview.status", async () => ({
        capability: "preview",
        active: true,
        adapterMode: "bundled-thin",
      }));
    }
    return () => {};
  },
};
