import { useInsertionEffect, useState } from "react";

// Keep the mutable callback slot outside `useStableCallback`'s V8 closure
// context so `stable` cannot pin the mount render's `fn` across updates.
function createStableCallbackBox<Args extends ReadonlyArray<unknown>, Result>(
  initial: (...args: Args) => Result,
) {
  let current = initial;
  return {
    call: (...args: Args): Result => current(...args),
    set: (next: (...args: Args) => Result) => {
      current = next;
    },
  };
}

/** Call only from handlers and effects; render sees the previous commit's fn. */
export function useStableCallback<Args extends ReadonlyArray<unknown>, Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const [box] = useState(() => createStableCallbackBox(fn));
  // Insertion effects run before every layout effect in the commit, so a
  // child's layout effect already calls this render's fn.
  // oxlint-disable-next-line cobyte/no-unreasoned-state-sync -- updates the box during commit, before any layout effect can call the stable callback
  useInsertionEffect(() => {
    box.set(fn);
  });
  return box.call;
}
