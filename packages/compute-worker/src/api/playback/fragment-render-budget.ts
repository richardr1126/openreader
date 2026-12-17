// In-request fragment rendering does not go through the job scheduler.
// Keep a small, shared per-worker budget and don't queue excess requests.
export function createFragmentRenderBudget(capacity = 2) {
  let active = 0;
  return {
    tryAcquire(): (() => void) | undefined {
      if (active >= capacity) return;
      ++active;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        --active;
      };
    },
  };
}
