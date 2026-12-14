import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import {
  AbstractSigner, JsonRpcProvider, TransactionReceipt, ZeroHash, toBeHex,
  type TransactionRequest, type TransactionResponse, type TypedDataDomain, type TypedDataField,
} from "ethers";
import { createChainApi, type ChainClient } from "../src/chain/index";
import { contractInterface, DEPLOY_BLOCK } from "../src/chain/contract";
import { CONTRACT_ADDRESS } from "../src/config";

const a = "0x0000000000000000000000000000000000000001";
const b = "0x0000000000000000000000000000000000000002";
const head = DEPLOY_BLOCK + 5_001;
function event(name: string, values: unknown[], block: number, index: number) {
  return {
    ...contractInterface.encodeEventLog(contractInterface.getEvent(name)!, values),
    address: CONTRACT_ADDRESS, transactionHash: ZeroHash, blockHash: ZeroHash,
    blockNumber: toBeHex(block), transactionIndex: "0x0", logIndex: toBeHex(index), removed: false,
  };
}
class ReceiptProvider extends JsonRpcProvider {
  method = "";
  receiptReads = 0;
  async getTransactionReceipt(_hash: string): Promise<TransactionReceipt> {
    this.receiptReads++;
    await new Promise((r) => setTimeout(r, 5));
    const encoded = contractInterface.encodeEventLog(contractInterface.getEvent("GameCreated")!, [42n, a, b, 900n]);
    return new TransactionReceipt({
      hash: ZeroHash, to: CONTRACT_ADDRESS, from: a, contractAddress: null, index: 0,
      blockHash: ZeroHash, blockNumber: head, logsBloom: `0x${"00".repeat(256)}`,
      gasUsed: 21_000n, cumulativeGasUsed: 21_000n, gasPrice: 1n, type: 2, status: 1, root: null,
      logs: this.method === "createGame" ? [{ ...encoded, address: CONTRACT_ADDRESS, transactionHash: ZeroHash, blockHash: ZeroHash, blockNumber: head, transactionIndex: 0, index: 0, removed: false }] : [],
    }, this);
  }
}
class TestSigner extends AbstractSigner {
  writes: string[] = [];
  async getAddress() { return a; }
  connect(provider: JsonRpcProvider) { return new TestSigner(provider); }
  async signTransaction(_tx: TransactionRequest): Promise<string> { throw new Error("Not used"); }
  async signMessage(_message: string | Uint8Array): Promise<string> { throw new Error("Not used"); }
  async signTypedData(_domain: TypedDataDomain, _types: Record<string, TypedDataField[]>, _value: Record<string, unknown>): Promise<string> { throw new Error("Not used"); }
  async sendTransaction(tx: TransactionRequest): Promise<TransactionResponse> {
    const parsed = contractInterface.parseTransaction({ data: String(tx.data) })!;
    this.writes.push(parsed.name);
    (this.provider as ReceiptProvider).method = parsed.name;
    // Ethers Contract wraps the response; its real wait() reads the provider receipt.
    return { hash: ZeroHash, from: a, to: CONTRACT_ADDRESS, data: tx.data, nonce: 0 } as TransactionResponse;
  }
}

describe("ChainApi against an offline RPC", () => {
  let server: Server;
  let rpcUrl: string;
  const ranges: { fromBlock: string; toBlock: string; topics: string[] }[] = [];
  const gameReads: bigint[] = [];
  const logs = [event("GameAccepted", [3n, 900n], DEPLOY_BLOCK + 1, 2), event("GameCreated", [3n, a, b, 900n], DEPLOY_BLOCK + 1, 1)];
  before(async () => {
    server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      const reply = (call: { id: number; method: string; params: any[] }) => {
        let result: unknown;
        switch (call.method) {
          case "eth_chainId": result = "0xaa36a7"; break;
          case "eth_blockNumber": result = toBeHex(head); break;
          case "eth_call": {
            const parsed = contractInterface.parseTransaction({ data: call.params[0].data })!;
            if (parsed.name === "nextGameId") result = contractInterface.encodeFunctionResult("nextGameId", [4n]);
            else if (parsed.name === "game") {
              gameReads.push(parsed.args[0]);
              result = contractInterface.encodeFunctionResult("game", [[a, b, 2, 0, 0, 3, 3, 0, [0, 0, 0, 0], 900n]]);
            } else throw new Error(`Unexpected eth_call ${parsed.name}`);
            break;
          }
          case "eth_getLogs": {
            const filter = call.params[0];
            ranges.push(filter);
            result = logs.filter((log) => Number(BigInt(log.blockNumber)) >= Number(BigInt(filter.fromBlock)) && Number(BigInt(log.blockNumber)) <= Number(BigInt(filter.toBlock)));
            break;
          }
          default: throw new Error(`Unexpected RPC ${call.method}`);
        }
        return { jsonrpc: "2.0", id: call.id, result };
      };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(Array.isArray(input) ? input.map(reply) : reply(input)));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    rpcUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  let api: ChainClient;
  afterEach(() => api?.dispose());
  it("reads games and the descending recent list without a wallet", async () => {
    api = createChainApi({ rpcUrl });
    assert.equal(api.address(), null);
    assert.equal((await api.getGame(1n)).status, "Active");
    const start = gameReads.length;
    assert.deepEqual((await api.listRecentGames(2)).map((game) => game.id), [3n, 2n]);
    assert.deepEqual(gameReads.slice(start), [3n, 2n]);
    assert.deepEqual(await api.listRecentGames(0), []);
    await assert.rejects(api.acceptGame(1n), (error) => error instanceof Error && error.cause instanceof Error && /Connect/.test(error.cause.message));
  });
  it("queries indexed IDs from deployment in bounded ranges and returns chain order", async () => {
    ranges.length = 0;
    api = createChainApi({ rpcUrl });
    const events = await api.getEvents(3n);
    assert.deepEqual(events.map((event) => event.kind), ["GameCreated", "GameAccepted"]);
    assert.equal(ranges.length, 2);
    assert.equal(Number(BigInt(ranges[0].fromBlock)), DEPLOY_BLOCK);
    assert.equal(Number(BigInt(ranges[0].toBlock)), DEPLOY_BLOCK + 4_999);
    assert.equal(Number(BigInt(ranges[1].fromBlock)), DEPLOY_BLOCK + 5_000);
    assert.equal(ranges[0].topics[1], `0x${"0".repeat(63)}3`);
  });
  it("takes the created ID from its receipt, waits one confirmation and measures elapsed time", async () => {
    const provider = new ReceiptProvider(rpcUrl, 11155111, { staticNetwork: true });
    const signer = new TestSigner(provider);
    api = createChainApi({ rpcUrl, signer });
    try {
      assert.equal(await api.connect(), a);
      const created = await api.createGame(b);
      assert.equal(created.id, 42n); // Not nextGameId - 1: other creators can race.
      assert.equal(created.tx.hash, ZeroHash);
      assert.equal(created.tx.gasUsed, "21000");
      assert(created.tx.seconds >= 0.004);
      await api.acceptGame(42n);
      await api.hint(42n, false, 2);
      await api.declare(42n, 1, "Discard");
      await api.claimTimeout(42n);
      assert.deepEqual(signer.writes, ["createGame", "acceptGame", "hint", "declare", "claimTimeout"]);
      assert.equal(provider.receiptReads, 5);
    } finally { provider.destroy(); }
  });
});
