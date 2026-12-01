// oxlint-disable-next-line cobyte/no-hookless-use-function -- Stable constant local-first compatibility stub after retiring hosted identity.
export function useAuthLoadFailed() {
  return false;
}

export function retryAuthLoad() {
  window.location.reload();
}
