// oxlint-disable-next-line cobyte/no-hookless-use-function -- Stable constant local-first compatibility stub after retiring commercial Clerk.
export function useClerkLoadFailed() {
  return false;
}

export function retryClerkLoad() {
  window.location.reload();
}
