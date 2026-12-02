import { DpopProof, ManagedRelay } from "@cobyte/client-runtime/relay";
import * as Layer from "effect/Layer";

import { loadOrCreateProofKey } from "./dpop";

const layerRelayDpopSigner = DpopProof.layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: loadOrCreateProofKey(),
});

export const layer = ManagedRelay.layer.pipe(Layer.provideMerge(layerRelayDpopSigner));
