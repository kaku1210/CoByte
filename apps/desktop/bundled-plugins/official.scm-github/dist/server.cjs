"use strict";
// Bundled official adapter for GitHub SCM capabilities (Wave 2 thin adapter).
module.exports = {
  id: "official.scm-github",
  activate(ctx) {
    if (typeof ctx?.registerCommand === "function") {
      ctx.registerCommand("official.scm-github.status", async () => ({
        provider: "github",
        active: true,
        adapterMode: "bundled-thin",
      }));
    }
    return () => {};
  },
};
