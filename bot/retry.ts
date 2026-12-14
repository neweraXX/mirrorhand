import { performance } from "node:perf_hooks";

export interface RetryClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
const clock: RetryClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
function aclError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const e = current as { name?: string; cause?: unknown };
    if (e.name === "AclUserDecryptionError" || e.name === "AclPublicDecryptionError") return true;
    current = e.cause;
  }
  return false;
}
/** At most 30 attempts at 0,3,...87s; never start a request at/after 90s. */
export async function retryAcl<T>(action: (remainingMs: number) => Promise<T>, timer: RetryClock = clock): Promise<T> {
  const started = timer.now();
  let lastError: unknown;
  for (let attempt = 0; ; attempt++) {
    const remaining = Math.floor(90_000 - (timer.now() - started));
    if (remaining <= 0 || attempt >= 30) throw lastError;
    try {
      return await action(remaining);
    } catch (error) {
      if (!aclError(error) || timer.now() - started >= 90_000) throw error;
      lastError = error;
      const wait = Math.min(3_000, 90_000 - (timer.now() - started));
      await timer.sleep(wait);
    }
  }
}
