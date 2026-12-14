import {
  AbiCoder,
  Contract,
  FetchRequest,
  JsonRpcProvider,
  Wallet,
  getAddress,
  toBeHex,
  type TransactionResponse,
  type TransactionReceipt,
  Interface,
} from "ethers";
import { ZamaSDK, type ClearValue, type GenericStorage, type Hex } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { node } from "@zama-fhe/sdk/node";
import { sepolia } from "@zama-fhe/sdk/chains";
import { ABI } from "./abi";
import { Instrumentation, type Action, type Observer, type OperationContext } from "./telemetry";
import { bounded, checkAbort } from "./async";
import { perspective, sameAddress, visibleCards } from "./roles";
import type { Chain, GameView, HistoryEvent, Pending, Snapshot } from "./wick";
import { resolveRules, type Hint, type Slot, type Rules } from "../engine/game";

export interface RuleGetters {
  turns(): Promise<bigint>;
  winScore(): Promise<bigint>;
  maxTokens(): Promise<bigint>;
}
export function createdGameId(
  logs: readonly { address: string; topics: readonly string[]; data: string }[],
  contract: string,
  creator: string,
  partner: string,
): bigint {
  const iface = new Interface(ABI);
  const ids = logs.flatMap((log) => {
    if (!sameAddress(log.address, contract)) return [];
    try {
      const event = iface.parseLog(log);
      return event?.name === "GameCreated" &&
        sameAddress(event.args.creator, creator) &&
        sameAddress(event.args.partner, partner)
        ? [event.args.id as bigint]
        : [];
    } catch {
      return [];
    }
  });
  if (ids.length !== 1) throw new Error("Missing unique GameCreated event");
  return ids[0];
}
/** Startup only. Missing/invalid getters fail initialization instead of falling back to local defaults. */
export async function readContractRules(contract: RuleGetters): Promise<Rules> {
  const values = await Promise.all([contract.turns(), contract.winScore(), contract.maxTokens()]);
  if (values.some((value) => typeof value !== "bigint" || value < 0n || value > 255n))
    throw new Error("Invalid contract rules");
  return Object.freeze(
    resolveRules({ turns: Number(values[0]), winScore: Number(values[1]), maxTokens: Number(values[2]), lives: 3 }),
  );
}

function memoryStorage(): GenericStorage {
  const values = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return (values.get(key) as T | undefined) ?? null;
    },
    async set<T>(key: string, value: T) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
  };
}
function handle(value: string): Hex {
  if (!/^0x[\da-f]{64}$/i.test(value) || BigInt(value) === 0n) throw new Error("Invalid encrypted handle");
  return value as Hex;
}
function card(value: ClearValue | undefined): number {
  if (
    (typeof value !== "number" && typeof value !== "bigint") ||
    !Number.isInteger(Number(value)) ||
    Number(value) < 0 ||
    Number(value) > 7
  )
    throw new Error("Invalid decrypted card");
  return Number(value);
}
function match(value: ClearValue | undefined): boolean {
  if (typeof value === "boolean") return value;
  if (value !== 0 && value !== 1 && value !== 0n && value !== 1n) throw new Error("Invalid decrypted hint");
  return value === 1 || value === 1n;
}
type Located = { event: HistoryEvent; block: number };
const STATUSES = ["None", "WaitAccept", "Active", "Pending", "Ended", "Aborted"] as const;
const OUTCOMES = ["None", "Win", "Lose"] as const;

export class EthersChain implements Chain {
  readonly address: string;
  readonly #contract: Contract;
  readonly #instrumentation: Instrumentation;
  readonly #history = new Map<bigint, { through: number; hash?: string; events: Located[] }>();
  private constructor(
    private readonly provider: JsonRpcProvider,
    wallet: Wallet,
    private readonly sdk: ZamaSDK,
    private readonly contractAddress: Hex,
    private readonly fromBlock: number,
    private readonly rules: Rules,
    observer?: Observer,
  ) {
    this.address = wallet.address;
    this.#contract = new Contract(contractAddress, ABI, wallet);
    this.#instrumentation = new Instrumentation(wallet.address, observer);
  }
  static async connect(
    env: NodeJS.ProcessEnv,
    options: { observer?: Observer; signal?: AbortSignal } = {},
  ): Promise<EthersChain> {
    // Never include invalid inputs or third-party errors in thrown/logged messages.
    if (!env.WICK_PK || !env.SEPOLIA_RPC_URL || !env.MIRRORHAND_ADDRESS) throw new Error("Missing Wick configuration");
    const request = new FetchRequest(env.SEPOLIA_RPC_URL);
    request.timeout = 30_000;
    const provider = new JsonRpcProvider(request);
    let sdk: ZamaSDK | undefined;
    try {
      if ((await bounded(options.signal, () => provider.getNetwork())).chainId !== BigInt(sepolia.id))
        throw new Error("Wrong chain");
      const wallet = new Wallet(env.WICK_PK, provider);
      const address = getAddress(env.MIRRORHAND_ADDRESS) as Hex;
      if (BigInt(address) === 0n || (await bounded(options.signal, () => provider.getCode(address))) === "0x")
        throw new Error("Missing contract");
      const fromBlock = Number(env.MIRRORHAND_FROM_BLOCK ?? 0);
      if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) throw new Error("Invalid start block");
      const contract = new Contract(address, ABI, wallet);
      const rules = await bounded(options.signal, () =>
        readContractRules({
          turns: () => contract.turns(),
          winScore: () => contract.winScore(),
          maxTokens: () => contract.maxTokens(),
        }),
      );
      const config = createConfig({
        chains: [{ ...sepolia, network: env.SEPOLIA_RPC_URL }],
        signer: wallet,
        relayers: { [sepolia.id]: node({ timeout: 90_000, debug: false }) },
        storage: memoryStorage(),
        telemetry: "off",
      });
      await bounded(options.signal, async () => {
        await config.signer?.refreshWalletAccount?.();
      });
      sdk = new ZamaSDK(config);
      await bounded(options.signal, () => sdk!.permits.grantPermit([address]));
      return new EthersChain(provider, wallet, sdk, address, fromBlock, rules, options.observer);
    } catch {
      sdk?.dispose();
      provider.destroy();
      throw new Error("Wick connection failed");
    }
  }
  async now(context?: OperationContext): Promise<number> {
    const block = await bounded(context?.signal, () => this.provider.getBlock("latest"));
    if (!block) throw new Error("Missing block");
    return block.timestamp;
  }
  async readRules(context?: OperationContext): Promise<Rules> {
    checkAbort(context?.signal);
    return this.rules;
  }
  async nextGameId(context?: OperationContext): Promise<bigint> {
    return bounded(context?.signal, () => this.#contract.nextGameId());
  }
  async #events(id: bigint, through: number, context?: OperationContext): Promise<HistoryEvent[]> {
    let cached = this.#history.get(id);
    // Invalidate cached history on rollback or a changed ancestor, including deep reorgs.
    if (
      !cached ||
      cached.through > through ||
      (cached.hash && (await this.provider.getBlock(cached.through))?.hash !== cached.hash)
    ) {
      cached = { through: this.fromBlock - 1, events: [] };
    }
    const head = await this.provider.getBlock(through);
    if (!head?.hash) throw new Error("Missing history head");
    const events = [...cached.events];
    const iface = this.#contract.interface;
    for (let start = cached.through + 1; start <= through; start += 2_000) {
      checkAbort(context?.signal);
      const logs = await this.provider.getLogs({
        address: this.contractAddress,
        fromBlock: start,
        toBlock: Math.min(start + 1_999, through),
        topics: [[iface.getEvent("Hinted")!.topicHash, iface.getEvent("Resolved")!.topicHash], toBeHex(id, 32)],
      });
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
      for (const log of logs) {
        const parsed = iface.parseLog(log)!;
        const a = parsed.args;
        const event: HistoryEvent =
          parsed.name === "Hinted"
            ? { type: "Hint", receiver: a.receiver, byColor: a.byColor, value: Number(a.value) }
            : { type: "Replace", owner: a.player, slot: Number(a.slot) as Slot };
        events.push({ event, block: log.blockNumber });
      }
    }
    // Only the final hint to Wick in a block can be recovered through eth_call:
    // hintOf stores one handle. Earlier same-block hints are safely omitted.
    const lastHint = new Map<number, number>();
    events.forEach(({ event, block }, i) => {
      if (event.type === "Hint" && event.receiver.toLowerCase() === this.address.toLowerCase()) lastHint.set(block, i);
    });
    for (const [block, i] of lastHint) {
      checkAbort(context?.signal);
      const event = events[i].event;
      if (event.type === "Hint" && !event.handles) {
        event.handles = [
          await this.#contract.hintOf(id, this.address, 0, { blockTag: block }),
          await this.#contract.hintOf(id, this.address, 1, { blockTag: block }),
        ];
      }
    }
    if ((await this.provider.getBlock(through))?.hash !== head.hash) throw new Error("History changed during scan");
    this.#history.set(id, { through, hash: head.hash, events });
    return events.map((e) => e.event);
  }
  async read(id: bigint, forDecision = false, context?: OperationContext): Promise<Snapshot> {
    return bounded(context?.signal, async () => {
      const blockTag = await this.provider.getBlockNumber();
      const g = await this.#contract.game(id, { blockTag });
      const game: GameView = {
        creator: g.creator,
        partner: g.partner,
        status: STATUSES[Number(g.status)],
        outcome: OUTCOMES[Number(g.outcome)],
        turn: Number(g.turn),
        lives: Number(g.lives),
        tokens: Number(g.tokens),
        score: Number(g.score),
        fireworks: Array.from(g.fireworks, Number) as GameView["fireworks"],
        deadline: Number(g.deadline),
      };
      const snapshot: Snapshot = { game, history: [] };
      if (game.status === "Pending") {
        const p = await this.#contract.pending(id, { blockTag });
        snapshot.pending = {
          owner: p.owner,
          slot: Number(p.slot),
          action: Number(p.action),
          handle: p.handle,
          slotVersion: Number(p.slotVersion),
        } as Pending;
      }
      const view = perspective(game, this.address);
      if (forDecision && game.status === "Active" && view && game.turn % 2 === view.role) {
        snapshot.partnerHandles = await visibleCards(game, this.address, (owner, slot) =>
          this.#contract.cardOf(id, owner, slot, { blockTag }),
        );
        snapshot.history = await this.#events(id, blockTag, context);
      }
      return snapshot;
    });
  }
  async decryptCard(value: string, context?: OperationContext): Promise<number> {
    const encryptedValue = handle(value);
    const values = await this.#instrumentation.decrypt("card", context, (remaining, signal) =>
      this.sdk.decryption.decryptValues([{ encryptedValue, contractAddress: this.contractAddress }], {
        timeout: remaining,
        signal,
      }),
    );
    return card(values[encryptedValue]);
  }
  async decryptHint(value: string, context?: OperationContext): Promise<boolean> {
    const encryptedValue = handle(value);
    const values = await this.#instrumentation.decrypt("hint", context, (remaining, signal) =>
      this.sdk.decryption.decryptValues([{ encryptedValue, contractAddress: this.contractAddress }], {
        timeout: remaining,
        signal,
      }),
    );
    return match(values[encryptedValue]);
  }
  async decryptPublic(value: string, context?: OperationContext): Promise<{ card: number; proof: string }> {
    const encryptedValue = handle(value);
    const result = await this.#instrumentation.decrypt("pending", context, (remaining, signal) =>
      this.sdk.decryption.decryptPublicValues([encryptedValue], {
        timeout: remaining,
        signal,
      }),
    );
    const clear = card(result.clearValues[encryptedValue]);
    if (
      result.abiEncodedClearValues.toLowerCase() !== AbiCoder.defaultAbiCoder().encode(["uint8"], [clear]).toLowerCase()
    ) {
      throw new Error("Invalid public cleartext encoding");
    }
    return { card: clear, proof: result.decryptionProof };
  }
  async #send(
    action: Action,
    id: bigint | undefined,
    tx: () => Promise<TransactionResponse>,
    context?: OperationContext,
    identify?: (receipt: TransactionReceipt) => bigint,
  ): Promise<TransactionReceipt> {
    return this.#instrumentation.transaction(action, id, context, tx, identify);
  }
  async createGame(partner: string, context?: OperationContext): Promise<bigint> {
    const identify = (r: TransactionReceipt) => createdGameId(r.logs, this.contractAddress, this.address, partner);
    return identify(await this.#send("create", undefined, () => this.#contract.createGame(partner), context, identify));
  }
  async accept(id: bigint, context?: OperationContext): Promise<void> {
    await this.#send("accept", id, () => this.#contract.acceptGame(id), context);
  }
  async hint(id: bigint, hint: Hint, context?: OperationContext): Promise<void> {
    await this.#send("hint", id, () => this.#contract.hint(id, hint.byColor, hint.value), context);
  }
  async declare(id: bigint, slot: Slot, action: 0 | 1, context?: OperationContext): Promise<void> {
    await this.#send("declare", id, () => this.#contract.declare(id, slot, action), context);
  }
  async resolve(id: bigint, card: number, proof: string, context?: OperationContext): Promise<void> {
    await this.#send("resolve", id, () => this.#contract.resolve(id, card, proof), context);
  }
  async claimTimeout(id: bigint, context?: OperationContext): Promise<void> {
    await this.#send("claimTimeout", id, () => this.#contract.claimTimeout(id), context);
  }
  async watch(wake: () => void): Promise<() => Promise<void>> {
    // Events trigger sweeps; the runtime also polls to recover missed events/deadlines.
    await this.#contract.on("*", wake);
    return async () => {
      await this.#contract.off("*", wake);
    };
  }
  close(): void {
    this.sdk.dispose();
    this.provider.destroy();
    this.#history.clear();
  }
}
