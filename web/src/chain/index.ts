import { AbiCoder, Contract, FetchRequest, JsonRpcProvider, getAddress, type TransactionReceipt, type TransactionResponse } from "ethers";
import { CONTRACT_ADDRESS, RPC_URL } from "../config";
import { ABI, DEPLOY_BLOCK } from "./contract";
import { checkOwnAccess, createSession, type Session } from "./decrypt";
import { friendly, retryAcl } from "./errors";
import { eventFilter, orderedEvents, pollEvents } from "./events";
import { actionCode, card, handle, hintBit, isZeroHandle, mapGame, mapPending, slot } from "./values";
import { walletConnection, type WalletContext } from "./wallet";
import type { ChainOptions } from "./options";
import type { ChainApi, GameEvent, GameView, TxInfo } from "./types";

export type { ChainOptions } from "./options";
export interface ChainClient extends ChainApi { /** Release timers, wallet listeners and in-memory SDK clients. */ dispose(): void }

export function createChainApi(opts: ChainOptions = {}): ChainClient {
  const rpcUrl = opts.rpcUrl ?? RPC_URL;
  const address = getAddress(opts.contract ?? CONTRACT_ADDRESS) as `0x${string}`;
  const fromBlock = opts.fromBlock ?? DEPLOY_BLOCK;
  if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) throw new Error("Invalid deployment block");
  const request = new FetchRequest(rpcUrl);
  request.timeout = 30_000;
  const provider = new JsonRpcProvider(request);
  const reader = new Contract(address, ABI, provider);
  const wallet = walletConnection(opts, rpcUrl);
  const sessions = new Map<string, Promise<Session>>();
  const watchers = new Set<() => void>();
  let disposed = false;
  const ensureOpen = (): void => { if (disposed) throw new Error("Chain client is disposed"); };
  const run = <T>(message: string, work: () => Promise<T>): Promise<T> => friendly(message, async () => { ensureOpen(); return work(); });
  async function session(ctx: WalletContext, publicOnly = false): Promise<Session> {
    wallet.check(ctx);
    // Public decryption uses a separate SDK so it cannot seed a private ACL test's cache.
    const key = `${ctx.transportId}:${ctx.address.toLowerCase()}:${publicOnly ? "public" : "private"}`;
    let pending = sessions.get(key);
    if (!pending) {
      pending = createSession(ctx.signer, rpcUrl, opts);
      sessions.set(key, pending);
      pending.catch(() => { if (sessions.get(key) === pending) sessions.delete(key); });
    }
    const result = await pending;
    if (disposed) { result.dispose(); throw new Error("Chain client is disposed"); }
    wallet.check(ctx);
    if (!publicOnly) await result.permit(address);
    wallet.check(ctx);
    return result;
  }
  const getGame = (id: bigint): Promise<GameView> => run("Could not load this game.", async () => mapGame(id, await reader.game(id)));
  const nextGameId = (): Promise<bigint> => run("Could not load recent games.", async () => BigInt(await reader.nextGameId()));
  async function readEvents(id: bigint, first: number, last: number): Promise<GameEvent[]> {
    const logs = [];
    // Bound each eth_getLogs range for public RPC limits; id is an indexed topic.
    for (let from = first; from <= last; from += 5_000) {
      logs.push(...await reader.queryFilter(eventFilter(id), from, Math.min(from + 4_999, last)));
    }
    return orderedEvents(logs);
  }
  async function send(ctx: WalletContext, method: string, args: unknown[]): Promise<{ tx: TxInfo; receipt: TransactionReceipt }> {
    wallet.check(ctx);
    const writer = new Contract(address, ABI, ctx.signer);
    const started = performance.now();
    const response = await writer.getFunction(method)(...args) as TransactionResponse;
    let receipt: TransactionReceipt | null;
    try {
      receipt = await response.wait(1, 300_000);
      if (!receipt || receipt.status !== 1) throw new Error("Transaction did not succeed");
    } catch (cause) {
      // Preserve a broadcast hash on timeouts/reverts; callers must not blindly resend.
      throw Object.assign(new Error("Transaction sent; check its confirmation in your wallet.", { cause }), { transactionHash: response.hash });
    }
    return { receipt, tx: { hash: receipt.hash, gasUsed: receipt.gasUsed.toString(), seconds: (performance.now() - started) / 1_000 } };
  }
  const write = (method: string, args: unknown[]): Promise<TxInfo> => run("Could not confirm the transaction. Check your wallet.", async () => {
    const ctx = await wallet.requireContext();
    return (await send(ctx, method, args)).tx;
  });
  async function player(id: bigint): Promise<{ ctx: WalletContext; other: string }> {
    const ctx = await wallet.requireContext();
    const game = await getGame(id);
    const me = ctx.address.toLowerCase();
    const other = me === game.creator.toLowerCase() ? game.partner : me === game.partner.toLowerCase() ? game.creator : undefined;
    if (!other) throw new Error("This wallet is not a player in this game");
    wallet.check(ctx);
    return { ctx, other };
  }
  async function privateValues(ctx: WalletContext, handles: `0x${string}`[]) {
    const client = await session(ctx);
    const values = await retryAcl((options) => {
      wallet.check(ctx);
      return client.sdk.decryption.decryptValues(handles.map((encryptedValue) => ({ encryptedValue, contractAddress: address })), options);
    }, ["AclUserDecryptionError", "AclPublicDecryptionError"]);
    wallet.check(ctx);
    return values;
  }
  return {
    getGame, nextGameId,
    listRecentGames: (limit) => run("Could not load recent games.", async () => {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid game limit");
      const next = await nextGameId();
      const games: GameView[] = [];
      for (let id = next - 1n; id > 0n && games.length < limit; id--) games.push(await getGame(id));
      return games;
    }),
    getEvents: (id) => run("Could not load game events.", async () => readEvents(id, fromBlock, await provider.getBlockNumber())),
    connect: () => run("Could not connect your wallet to Sepolia.", wallet.connect),
    address: wallet.address,
    createGame: (partner) => run("Could not create the game.", async () => {
      const ctx = await wallet.requireContext();
      const { tx, receipt } = await send(ctx, "createGame", [getAddress(partner)]);
      const event = orderedEvents(receipt.logs.filter((log) => log.address.toLowerCase() === address.toLowerCase()))
        .find((e) => e.kind === "GameCreated");
      if (!event) throw new Error("Transaction has no GameCreated event");
      return { id: event.id, tx };
    }),
    acceptGame: (id) => write("acceptGame", [id]),
    hint: (id, byColor, value) => run("Could not send the hint.", async () => {
      if (!Number.isInteger(value) || (byColor ? value < 0 || value > 3 : value < 1 || value > 2)) throw new Error("Invalid hint value");
      return write("hint", [id, byColor, value]);
    }),
    declare: (id, index, action) => run("Could not declare this card.", async () => {
      slot(index);
      return write("declare", [id, index, actionCode(action)]);
    }),
    claimTimeout: (id) => write("claimTimeout", [id]),
    resolve: (id) => run("Could not reveal and resolve this action.", async () => {
      const ctx = await wallet.requireContext();
      const pending = mapPending(await reader.pending(id));
      const encrypted = handle(pending.handle);
      if (isZeroHandle(encrypted)) throw new Error("There is no pending card");
      const started = performance.now();
      const client = await session(ctx, true);
      const result = await retryAcl((options) => {
        wallet.check(ctx);
        return client.sdk.decryption.decryptPublicValues([encrypted], options);
      }, ["AclPublicDecryptionError"]);
      const decryptSeconds = (performance.now() - started) / 1_000;
      const clear = card(result.clearValues[encrypted]);
      if (result.abiEncodedClearValues.toLowerCase() !== AbiCoder.defaultAbiCoder().encode(["uint8"], [clear]).toLowerCase()) throw new Error("Public decryption ABI mismatch");
      if (!/^0x(?:[\da-f]{2})+$/i.test(result.decryptionProof)) throw new Error("Invalid decryption proof");
      // Another resolver/timeout may have consumed this pending action during decryption.
      const latest = mapPending(await reader.pending(id));
      if (latest.handle !== pending.handle || latest.slotVersion !== pending.slotVersion || latest.owner !== pending.owner || latest.slot !== pending.slot || latest.action !== pending.action) throw new Error("Pending action changed. Refresh this game.");
      const { tx } = await send(ctx, "resolve", [id, clear, result.decryptionProof]);
      return { ...tx, decryptSeconds };
    }),
    decryptPartnerHand: (id) => run("Could not decrypt your partner's hand.", async () => {
      const { ctx, other } = await player(id);
      const handles = await Promise.all([0, 1].map(async (index) => handle(await reader.cardOf(id, other, index))));
      const nonzero = handles.filter((h) => !isZeroHandle(h));
      const values = nonzero.length ? await privateValues(ctx, nonzero) : {};
      wallet.check(ctx);
      return { cards: handles.map((h) => isZeroHandle(h) ? null : card(values[h])) as [number | null, number | null] };
    }),
    decryptMyHints: (id) => run("Could not decrypt your hints.", async () => {
      const { ctx } = await player(id);
      const handles = await Promise.all([0, 1].map(async (index) => handle(await reader.hintOf(id, ctx.address, index))));
      const nonzero = handles.filter((h) => !isZeroHandle(h));
      const values = nonzero.length ? await privateValues(ctx, nonzero) : {};
      wallet.check(ctx);
      return { matches: handles.map((h) => isZeroHandle(h) ? null : hintBit(values[h])) as [boolean | null, boolean | null] };
    }),
    tryDecryptOwnCard: (id, index) => run("Could not check this card's privacy.", async () => {
      slot(index);
      const { ctx } = await player(id);
      const encrypted = handle(await reader.cardOf(id, ctx.address, index));
      if (isZeroHandle(encrypted)) throw new Error("Your hand is not dealt yet");
      const result = await checkOwnAccess(() => privateValues(ctx, [encrypted]));
      wallet.check(ctx);
      return result;
    }),
    watch(id, cb) {
      ensureOpen();
      const stop = pollEvents(fromBlock, () => provider.getBlockNumber(), (from, to) => readEvents(id, from, to), cb);
      const unsubscribe = () => { stop(); watchers.delete(unsubscribe); };
      watchers.add(unsubscribe);
      return unsubscribe;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const stop of watchers) stop();
      for (const pending of sessions.values()) void pending.then((client) => client.dispose(), () => {});
      sessions.clear();
      wallet.dispose();
      provider.destroy();
    },
  };
}
