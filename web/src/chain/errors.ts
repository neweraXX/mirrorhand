export function hasErrorName(error: unknown, names: readonly string[]): boolean {
  const seen = new Set<unknown>();
  for (let e = error; e && typeof e === "object" && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    if (names.includes(String((e as { name?: string }).name))) return true;
  }
  return false;
}

export async function friendly<T>(message: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (cause) { throw new Error(message, { cause }); }
}

type RetryClock = { now: () => number; sleep: (ms: number) => Promise<void> };
const clock: RetryClock = { now: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
/** Only named ACL propagation failures retry. RPC, denial, signature and proof errors fail immediately. */
export async function retryAcl<T>(
  run: (options: { timeout: number; signal: AbortSignal }) => Promise<T>,
  names: readonly string[],
  timing: RetryClock = clock,
  budgetMs = 90_000,
): Promise<T> {
  const deadline = timing.now() + budgetMs;
  let last: unknown;
  for (;;) {
    const remaining = deadline - timing.now();
    if (remaining <= 0) throw last ?? new Error("Decryption timed out");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run({ timeout: remaining, signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("Decryption timed out", { cause: last }));
          }, remaining);
        }),
      ]);
    } catch (error) {
      last = error;
      // NotEntitledError (SDK: "not a transient failure") is a real ACL denial even when it wraps AclUserDecryptionError: never retry it.
      if (hasErrorName(error, ["NotEntitledError"]) || !hasErrorName(error, names) || deadline - timing.now() <= 3_000) throw error;
    } finally { clearTimeout(timer); }
    await timing.sleep(3_000);
  }
}
