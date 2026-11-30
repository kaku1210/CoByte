"use strict";
// Bundled official adapter for GitLab SCM capabilities (Wave 2 thin adapter).
module.exports = {
  id: "official.scm-gitlab",
  activate(ctx) {
    if (typeof ctx?.registerCommand === "function") {
      ctx.registerCommand("official.scm-gitlab.status", async () => ({
        provider: "gitlab",
        active: true,
        adapterMode: "bundled-thin",
      }));
    }
    return () => {};
  },
};
