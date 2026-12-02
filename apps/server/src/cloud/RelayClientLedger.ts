import * as Layer from "effect/Layer";

// The strict composition root retains this mount point for existing builds.
export const layer = (_options: { readonly stateDir: string }) => Layer.empty;
