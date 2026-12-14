export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("operation_aborted");
}
/** Stop awaiting even a stalled transport; late results cannot start another operation. */
export function bounded<T>(signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  if (!signal) return action();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("operation_aborted"));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(() => {
        checkAbort(signal);
        return action();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    checkAbort(signal);
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("operation_aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
