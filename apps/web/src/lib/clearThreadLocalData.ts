import { scopedThreadKey } from "@cobyte/client-runtime/environment";
import type { ScopedThreadRef } from "@cobyte/contracts";
import { flushComposerDraftStorage, useComposerDraftStore } from "../composerDraftStore";
import { useManualThreadTasks } from "../components/chat/manualThreadTasks";
import { releaseComposerDraftUploads } from "./composerDraftUploads";

export function clearThreadLocalData(ref: ScopedThreadRef) {
  releaseComposerDraftUploads(ref);
  useComposerDraftStore.getState().clearDraftThread(ref);
  flushComposerDraftStorage();
  useManualThreadTasks.getState().removeThread(scopedThreadKey(ref));
}
