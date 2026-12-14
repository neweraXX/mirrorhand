import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { bounded, checkAbort, sleep } from "./async";
import { perspective, sameAddress } from "./roles";
import { Wick, type Chain, type GameView } from "./wick";
import type { DecryptionEvent, Observer, OperationContext, TelemetryEvent, TransactionEvent } from "./telemetry";
import type { Rules } from "../engine/game";

export interface SelfPlayConfig {
  games: number;
  parallelGames: number;
  gameTimeoutMs: number;
}
function validateConfig({ games, parallelGames, gameTimeoutMs }: SelfPlayConfig): SelfPlayConfig {
  if (
    !Number.isSafeInteger(games) ||
    games < 1 ||
    !Number.isInteger(parallelGames) ||
    parallelGames < 1 ||
    parallelGames > 3 ||
    !Number.isFinite(gameTimeoutMs) ||
    gameTimeoutMs < 1 ||
    gameTimeoutMs > 2_147_483_647
  )
    throw new Error("invalid_selfplay_configuration");
  return { games, parallelGames, gameTimeoutMs };
}
export function selfPlayConfig(env: NodeJS.ProcessEnv): SelfPlayConfig {
  return validateConfig({
    games: Number(env.GAMES ?? 5),
    parallelGames: Number(env.PARALLEL_GAMES ?? 2),
    gameTimeoutMs: Number(env.GAME_TIMEOUT_MIN ?? 20) * 60_000,
  });
}
export function redactor(values: readonly (string | undefined)[]): (text: string) => string {
  const secrets = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    secrets.add(value);
    if (/^(0x)?[a-f\d]{64}$/i.test(value)) {
      const raw = value.replace(/^0x/i, "");
      for (const variant of [raw, raw.toLowerCase(), raw.toUpperCase()]) {
        secrets.add(variant);
        secrets.add(`0x${variant}`);
        secrets.add(`0X${variant}`);
      }
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return (text) => {
    for (const secret of ordered) text = text.split(secret).join("[REDACTED]");
    return text;
  };
}
export interface SelfPlayChain extends Chain {
  createGame(partner: string, context?: OperationContext): Promise<bigint>;
}
type GameResult = "Running" | "Ended" | "Aborted" | "TimedOut" | "Stopped";
interface GameRecord {
  id: string;
  startedMs: number;
  finishedMs?: number;
  result: GameResult;
  game?: GameView;
}
type TxRecord = Omit<TransactionEvent, "kind" | "atMs" | "elapsedMs"> & {
  startedMs: number;
  lastMs: number;
  elapsedMs: number;
};
type DecryptRecord = Omit<DecryptionEvent, "kind" | "atMs"> & { startedMs: number; lastMs: number };
export class SelfPlayEvidence {
  readonly startedMs: number;
  #finishedMs?: number;
  #status: "RUNNING" | "COMPLETE" | "STOPPED" = "RUNNING";
  #reason?: string;
  #games = new Map<string, GameRecord>();
  #transactions = new Map<string, TxRecord>();
  #decryptions = new Map<string, DecryptRecord>();
  creationAttempts = 0;
  transactionFailed = false;
  #context: { contractAddress?: string; players?: { A: string; B: string }; rules?: Rules } = {};
  readonly config: SelfPlayConfig;
  constructor(
    config: SelfPlayConfig,
    private readonly now = Date.now,
    private readonly checkpoint: () => void = () => {},
    private readonly log: (line: string) => void = () => {},
  ) {
    this.startedMs = now();
    this.config = Object.freeze(validateConfig(config));
  }
  observe: Observer = (event: TelemetryEvent) => {
    if (event.kind === "transaction") {
      const old = this.#transactions.get(event.operationId);
      this.#transactions.set(event.operationId, {
        operationId: event.operationId,
        wallet: event.wallet,
        gameId: event.gameId ?? old?.gameId,
        action: event.action,
        phase: old?.phase === "failed" && event.phase === "submitted" ? "failed" : event.phase,
        txHash: event.txHash ?? old?.txHash,
        minedTxHash: event.minedTxHash ?? old?.minedTxHash,
        gasUsed: event.gasUsed ?? old?.gasUsed,
        blockNumber: event.blockNumber ?? old?.blockNumber,
        startedMs: old?.startedMs ?? event.atMs,
        lastMs: event.atMs,
        elapsedMs: event.elapsedMs,
      });
      if (event.phase === "failed") this.transactionFailed = true;
      this.log(
        `tx ${event.phase} game=${event.gameId ?? "creating"} action=${event.action} hash=${event.txHash ?? "-"}`,
      );
    } else {
      const old = this.#decryptions.get(event.operationId);
      this.#decryptions.set(event.operationId, {
        operationId: event.operationId,
        wallet: event.wallet,
        gameId: event.gameId,
        mode: event.mode,
        subject: event.subject,
        phase: event.phase,
        attempts: event.attempts,
        retries: event.retries,
        startedMs: old?.startedMs ?? event.atMs,
        lastMs: event.atMs,
        elapsedMs: event.elapsedMs,
      });
      this.log(
        `decrypt ${event.phase} game=${event.gameId ?? "-"} mode=${event.mode} seconds=${(event.elapsedMs / 1000).toFixed(3)} retries=${event.retries}`,
      );
    }
    this.checkpoint();
  };
  context(value: { contractAddress?: string; players?: { A: string; B: string }; rules?: Rules }): void {
    this.#context = { ...this.#context, ...value };
    this.checkpoint();
  }
  startGame(id: bigint, startedMs: number): void {
    if (this.#games.has(id.toString())) throw new Error("duplicate_game_id");
    this.#games.set(id.toString(), { id: id.toString(), startedMs, result: "Running" });
    this.checkpoint();
  }
  update(id: bigint, game: GameView): void {
    this.#games.get(id.toString())!.game = { ...game };
    this.checkpoint();
  }
  endGame(id: bigint, result: GameResult): void {
    const record = this.#games.get(id.toString())!;
    if (record.result !== "Running") return;
    record.result = result;
    record.finishedMs = this.now();
    this.log(
      `game=${id} result=${result} score=${record.game?.score ?? "unknown"} turn=${record.game?.turn ?? "unknown"}`,
    );
    this.checkpoint();
  }
  finish(status: "COMPLETE" | "STOPPED", reason?: string): void {
    this.#status = status;
    this.#reason = reason;
    this.#finishedMs = this.now();
    this.log(`run=${status} reason=${reason ?? "complete"}`);
    this.checkpoint();
  }
  snapshot() {
    const transactions = [...this.#transactions.values()];
    const gas = (steps: readonly TxRecord[]) =>
      steps.reduce((total, s) => total + BigInt(s.gasUsed ?? 0), 0n).toString();
    const games = [...this.#games.values()].map((record) => {
      const steps = transactions.filter((t) => t.gameId === record.id).sort((a, b) => a.startedMs - b.startedMs);
      let previous = record.startedMs;
      const decryptions = [...this.#decryptions.values()].filter((d) => d.gameId === record.id);
      return {
        id: record.id,
        result: record.result,
        chainStatus: record.game?.status ?? "Unknown",
        outcome: record.game?.outcome ?? "None",
        score: record.game?.score ?? null,
        lives: record.game?.lives ?? null,
        turn: record.game?.turn ?? null,
        startedAt: new Date(record.startedMs).toISOString(),
        finishedAt: record.finishedMs === undefined ? null : new Date(record.finishedMs).toISOString(),
        durationSeconds: ((record.finishedMs ?? this.now()) - record.startedMs) / 1000,
        txCount: steps.filter((t) => t.txHash).length,
        totalGas: gas(steps),
        steps: steps.map((t) => {
          const secondsSincePreviousStep = (t.lastMs - previous) / 1000;
          previous = t.lastMs;
          return { ...t, durationSeconds: t.elapsedMs / 1000, secondsSincePreviousStep };
        }),
        decryptions: decryptions.map((d) => ({ ...d, durationSeconds: d.elapsedMs / 1000 })),
        decryptionSummary: {
          userSeconds: decryptions.filter((d) => d.mode === "user").reduce((n, d) => n + d.elapsedMs / 1000, 0),
          publicSeconds: decryptions.filter((d) => d.mode === "public").reduce((n, d) => n + d.elapsedMs / 1000, 0),
          aclRetries: decryptions.reduce((n, d) => n + d.retries, 0),
        },
      };
    });
    const terminal = games.filter((g) => g.result === "Ended" || g.result === "Aborted");
    const wins = games.filter((g) => g.result === "Ended" && g.outcome === "Win").length;
    return {
      source: "sepolia-selfplay",
      ...this.#context,
      chainId: 11155111,
      sdkVersion: "3.9.2",
      config: this.config,
      startedAt: new Date(this.startedMs).toISOString(),
      finishedAt: this.#finishedMs === undefined ? null : new Date(this.#finishedMs).toISOString(),
      status: this.#status,
      reason: this.#reason,
      games,
      unassignedTransactions: transactions.filter((t) => !t.gameId || !this.#games.has(t.gameId)),
      summary: {
        requested: this.config.games,
        creationAttempts: this.creationAttempts,
        gamesCreated: games.length,
        notStarted: Math.max(0, this.config.games - this.creationAttempts),
        ended: games.filter((g) => g.result === "Ended").length,
        aborted: games.filter((g) => g.result === "Aborted").length,
        timedOut: games.filter((g) => g.result === "TimedOut").length,
        stopped: games.filter((g) => g.result === "Stopped").length,
        terminalGames: terminal.length,
        wins,
        meanScore: terminal.length ? terminal.reduce((n, g) => n + (g.score ?? 0), 0) / terminal.length : null,
        winPercent: games.length ? (wins * 100) / games.length : 0,
        meanGameSeconds: terminal.length ? terminal.reduce((n, g) => n + g.durationSeconds, 0) / terminal.length : null,
        totalTransactions: transactions.filter((t) => t.txHash).length,
        totalGas: gas(transactions),
        unconfirmedTransactions: transactions.filter((t) => t.txHash && t.gasUsed === undefined).length,
      },
      notes: [
        "Win rate denominator: all identified created games; means: Ended/Aborted games only.",
        "Local TimedOut/Stopped never means on-chain Aborted. In-flight broadcasts may settle after stopping.",
        "Only receipt gas is counted. No private card, boolean, proof, SDK error body or key is recorded.",
      ],
    };
  }
}
export interface SelfPlayOptions {
  signal?: AbortSignal;
  now?: () => number;
  pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollMs?: number;
}
/** Active games are interleaved; each wallet sends serially, with no nonce-sharing races. */
export async function runSelfPlay(
  a: SelfPlayChain,
  b: SelfPlayChain,
  evidence: SelfPlayEvidence,
  options: SelfPlayOptions = {},
) {
  const now = options.now ?? Date.now,
    pause = options.pause ?? sleep;
  const { games, parallelGames, gameTimeoutMs } = evidence.config;
  const active = new Map<bigint, number>();
  const bots = [new Wick(a), new Wick(b)];
  let expired: bigint | undefined;
  let budgetExpired = false;
  const budget = async <T>(started: number, action: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const remaining = Math.floor(gameTimeoutMs - (now() - started));
    if (remaining <= 0) {
      budgetExpired = true;
      throw new Error("game_timeout");
    }
    const timer = new AbortController(),
      timeout = setTimeout(() => {
        budgetExpired = true;
        timer.abort();
      }, remaining);
    const signal = options.signal ? AbortSignal.any([options.signal, timer.signal]) : timer.signal;
    try {
      const value = await bounded(signal, () => action(signal));
      if (now() - started >= gameTimeoutMs) {
        budgetExpired = true;
        throw new Error("game_timeout");
      }
      return value;
    } finally {
      clearTimeout(timeout);
    }
  };
  try {
    evidence.context({ players: { A: a.address, B: b.address } });
    if (sameAddress(a.address, b.address)) throw new Error("same_players");
    // Read-only startup check: do not take over pre-existing games or exceed the three-game cap.
    const setup = AbortSignal.any([AbortSignal.timeout(90_000), ...(options.signal ? [options.signal] : [])]);
    await bounded(setup, async () => {
      const nextId = await a.nextGameId({ signal: setup });
      for (let id = 1n; id < nextId; id++) {
        const { game } = await a.read(id, false, { signal: setup, gameId: id });
        if (
          (perspective(game, a.address) || perspective(game, b.address)) &&
          ["WaitAccept", "Active", "Pending"].includes(game.status)
        )
          throw new Error("existing_games");
      }
    });
    let created = 0;
    while (created < games || active.size) {
      checkAbort(options.signal);
      while (created < games && active.size < parallelGames) {
        const started = now();
        evidence.creationAttempts++;
        const id = await budget(started, (signal) => a.createGame(b.address, { signal }));
        evidence.startGame(id, started);
        active.set(id, started);
        created++;
      }
      for (const [id, started] of active) {
        expired = id;
        await budget(started, async (signal) => {
          let game = (await a.read(id, false, { gameId: id, signal })).game;
          evidence.update(id, game);
          for (const bot of bots) {
            if (game.status === "Ended" || game.status === "Aborted") break;
            await bot.tick({ gameIds: [id], signal });
            checkAbort(signal);
            if (evidence.transactionFailed) throw new Error("transaction_failed");
            game = (await a.read(id, false, { gameId: id, signal })).game;
            evidence.update(id, game);
          }
          if (game.status === "Ended" || game.status === "Aborted") {
            evidence.endGame(id, game.status);
            active.delete(id);
          }
        });
        expired = undefined;
      }
      if (active.size)
        await pause(
          Math.min(
            options.pollMs ?? 1000,
            ...[...active.values()].map((started) => Math.max(0, gameTimeoutMs - (now() - started))),
          ),
          options.signal,
        );
    }
    evidence.finish("COMPLETE");
  } catch (error) {
    const timeout = budgetExpired;
    for (const id of active.keys()) evidence.endGame(id, timeout && id === expired ? "TimedOut" : "Stopped");
    const code =
      error instanceof Error && ["same_players", "existing_games", "transaction_failed"].includes(error.message)
        ? error.message
        : "selfplay_operation_failed";
    evidence.finish("STOPPED", options.signal?.aborted ? "interrupted" : timeout ? "game_timeout" : code);
  } finally {
    for (const bot of bots) bot.offline();
  }
  return evidence.snapshot();
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const redact = redactor([env.PK_A, env.PK_B, env.SEPOLIA_RPC_URL]);
  const config = selfPlayConfig(env);
  if (!env.PK_A || !env.PK_B || !env.SEPOLIA_RPC_URL || !env.MIRRORHAND_ADDRESS)
    throw new Error("missing_selfplay_configuration");
  const output = "evidence/selfplay-sepolia.json";
  const controller = new AbortController(),
    stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let a: import("./chain").EthersChain | undefined, b: import("./chain").EthersChain | undefined;
  const save = () => {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(`${output}.tmp`, redact(JSON.stringify(evidence.snapshot(), null, 2)) + "\n");
    renameSync(`${output}.tmp`, output);
  };
  const evidence: SelfPlayEvidence = new SelfPlayEvidence(config, Date.now, save, (line) => console.log(redact(line)));
  try {
    save();
    const { EthersChain } = await import("./chain");
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    a = await EthersChain.connect({ ...env, WICK_PK: env.PK_A }, { observer: evidence.observe, signal });
    b = await EthersChain.connect({ ...env, WICK_PK: env.PK_B }, { observer: evidence.observe, signal });
    evidence.context({
      contractAddress: env.MIRRORHAND_ADDRESS,
      players: { A: a.address, B: b.address },
      rules: await a.readRules(),
    });
    const report = await runSelfPlay(a, b, evidence, { signal: controller.signal });
    process.exitCode = report.summary.ended === config.games ? 0 : 1;
  } catch {
    evidence.finish("STOPPED", "selfplay_start_or_transport_failed");
    process.exitCode = 1;
    console.error("selfplay_failed");
  } finally {
    a?.close();
    b?.close();
    save();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
if (require.main === module)
  void main().catch(() => {
    console.error("selfplay_configuration_or_evidence_failed");
    process.exitCode = 1;
  });
