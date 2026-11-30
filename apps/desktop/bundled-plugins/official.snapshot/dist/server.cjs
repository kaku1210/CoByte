"use strict";
// Bundled official adapter for desktop SnapShot capture capabilities (Wave 2 thin adapter).
module.exports = {
  id: "official.snapshot",
  activate(ctx) {
    if (typeof ctx?.registerCommand === "function") {
      ctx.registerCommand("official.snapshot.status", async () => ({
        capability: "snapshot",
        active: true,
        adapterMode: "bundled-thin",
      }));
    }
    return () => {};
  },
};
