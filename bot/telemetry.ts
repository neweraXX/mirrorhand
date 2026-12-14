import { performance } from "node:perf_hooks";
import { bounded, checkAbort } from "./async";
import { retryAcl, type RetryClock } from "./retry";
export interface OperationContext {
  gameId?: bigint;
  signal?: AbortSignal;
}
export type Action = "create" | "accept" | "hint" | "declare" | "resolve" | "claimTimeout";
interface Common {
  operationId: string;
  wallet: string;
  gameId?: string;
  atMs: number;
  elapsedMs: number;
}
export interface TransactionEvent extends Common {
  kind: "transaction";
  action: Action;
  phase: "started" | "submitted" | "confirmed" | "failed";
  txHash?: string;
  minedTxHash?: string;
  gasUsed?: string;
  blockNumber?: number;
}
export interface DecryptionEvent extends Common {
  kind: "decryption";
  mode: "user" | "public";
  subject: "card" | "hint" | "pending";
  phase: "started" | "completed" | "failed";
  attempts: number;
  retries: number;
}
export type TelemetryEvent = TransactionEvent | DecryptionEvent;
export type Observer = (event: TelemetryEvent) => void;
interface Receipt {
  hash?: string;
  gasUsed: bigint;
  status: number | null;
  blockNumber: number;
}
interface Broadcast<R> {
  hash: string;
  wait(confirmations: number, timeoutMs: number): Promise<R | null>;
}
export class Instrumentation {
  #sequence = 0;
  constructor(
    private readonly wallet: string,
    private readonly observer: Observer = () => {},
    private readonly wallNow = Date.now,
    private readonly monotonicNow = () => performance.now(),
    private readonly retryClock?: RetryClock,
  ) {}
  async transaction<R extends Receipt>(
    action: Action,
    gameId: bigint | undefined,
    context: OperationContext | undefined,
    broadcast: () => Promise<Broadcast<R>>,
    identify?: (receipt: R) => bigint,
  ): Promise<R> {
    const operationId = `${this.wallet}:${++this.#sequence}`,
      started = this.monotonicNow();
    let txHash: string | undefined, receipt: R | undefined;
    const emit = (phase: TransactionEvent["phase"]) =>
      this.observer({
        kind: "transaction",
        operationId,
        wallet: this.wallet,
        gameId: gameId?.toString(),
        action,
        phase,
        atMs: this.wallNow(),
        elapsedMs: this.monotonicNow() - started,
        txHash,
        minedTxHash: receipt?.hash,
        gasUsed: receipt?.gasUsed.toString(),
        blockNumber: receipt?.blockNumber,
      });
    checkAbort(context?.signal);
    emit("started");
    try {
      // Record the hash as soon as broadcast returns, even if the caller has since timed out.
      const tx = await bounded(context?.signal, async () => {
        const sent = await broadcast();
        txHash = sent.hash;
        emit("submitted");
        return sent;
      });
      const result = await bounded(context?.signal, () => tx.wait(1, 120_000));
      if (!result) throw new Error("Unconfirmed transaction");
      receipt = result;
      if (identify) gameId = identify(receipt);
      if (receipt.status !== 1) throw new Error("Transaction reverted");
      emit("confirmed");
      return receipt;
    } catch (error) {
      // ethers reverts can carry the mined receipt; retain gas without forwarding error text/data.
      const candidate = (error as { receipt?: R } | null)?.receipt;
      if (candidate && typeof candidate.gasUsed === "bigint") receipt = candidate;
      emit("failed");
      throw error;
    }
  }
  async decrypt<T>(
    subject: DecryptionEvent["subject"],
    context: OperationContext | undefined,
    request: (remainingMs: number, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const operationId = `${this.wallet}:${++this.#sequence}`,
      started = this.monotonicNow();
    let attempts = 0;
    const emit = (phase: DecryptionEvent["phase"]) =>
      this.observer({
        kind: "decryption",
        operationId,
        wallet: this.wallet,
        gameId: context?.gameId?.toString(),
        mode: subject === "pending" ? "public" : "user",
        subject,
        phase,
        attempts,
        retries: Math.max(0, attempts - 1),
        atMs: this.wallNow(),
        elapsedMs: this.monotonicNow() - started,
      });
    checkAbort(context?.signal);
    emit("started");
    try {
      const result = await bounded(context?.signal, () =>
        retryAcl((remaining) => {
          checkAbort(context?.signal);
          attempts++;
          const signals = [AbortSignal.timeout(remaining)];
          if (context?.signal) signals.push(context.signal);
          return request(remaining, AbortSignal.any(signals));
        }, this.retryClock),
      );
      emit("completed");
      return result;
    } catch (error) {
      emit("failed");
      throw error;
    }
  }
}
