import assert from "node:assert/strict";
import type { BrowserProvider } from "ethers";
import { walletConnection } from "../src/chain/wallet";
import type { WalletTransport } from "../src/chain/options";

const a = "0x0000000000000000000000000000000000000001";
const b = "0x0000000000000000000000000000000000000002";
const target = "0xaa36a7";
function mockWallet(initialChain = "0x1", unknownNetwork = false) {
  let chain = initialChain;
  let accounts = [a];
  let missing = unknownNetwork;
  const calls: string[] = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (event: string) => { for (const listener of listeners.get(event) ?? []) listener(); };
  const ethereum: WalletTransport = {
    async request({ method, params }) {
      calls.push(method);
      switch (method) {
        case "eth_chainId": return chain;
        case "eth_requestAccounts": case "eth_accounts": return accounts;
        case "wallet_switchEthereumChain":
          if (missing) throw Object.assign(new Error("Unknown chain"), { code: 4902 });
          chain = target;
          emit("chainChanged");
          return null;
        case "wallet_addEthereumChain": {
          const entry = (params as { chainId: string; rpcUrls: string[] }[])[0];
          assert.equal(entry.chainId, target);
          assert.deepEqual(entry.rpcUrls, ["https://rpc.invalid"]);
          missing = false;
          return null;
        }
        default: throw new Error(`Unexpected mock request ${method}`);
      }
    },
    on(event, listener) {
      const callbacks = listeners.get(event) ?? new Set();
      callbacks.add(listener);
      listeners.set(event, callbacks);
    },
    removeListener(event, listener) { listeners.get(event)?.delete(listener); },
  };
  return {
    ethereum, calls, listeners,
    changeAccount(next: string) { accounts = [next]; emit("accountsChanged"); },
    changeChain(next: string) { chain = next; emit("chainChanged"); },
  };
}
describe("browser wallet connection", () => {
  it("requests accounts, adds an unknown Sepolia network, switches, and exposes address synchronously", async () => {
    const mock = mockWallet("0x1", true);
    const connection = walletConnection({ ethereum: mock.ethereum }, "https://rpc.invalid");
    try {
      assert.equal(connection.address(), null);
      assert.equal(await connection.connect(), a);
      assert.equal(connection.address(), a);
      assert.deepEqual(mock.calls.filter((m) => m.startsWith("wallet_")), ["wallet_switchEthereumChain", "wallet_addEthereumChain", "wallet_switchEthereumChain"]);
      assert.equal((await connection.requireContext()).address, a);
    } finally { connection.dispose(); }
    assert.equal(connection.address(), null);
    assert([...mock.listeners.values()].every((listeners) => listeners.size === 0));
  });
  it("invalidates old decryption contexts immediately when wallet account or chain changes", async () => {
    const mock = mockWallet(target);
    const connection = walletConnection({ ethereum: mock.ethereum }, "https://rpc.invalid");
    try {
      await connection.connect();
      const ctx = await connection.requireContext();
      mock.changeAccount(b);
      assert.equal(connection.address(), null);
      assert.throws(() => connection.check(ctx), /changed/);
      await assert.rejects(connection.requireContext(), /Connect/);
      assert.equal(await connection.connect(), b);
      const other = await connection.requireContext();
      mock.changeChain("0x1");
      assert.equal(connection.address(), null);
      assert.throws(() => connection.check(other), /changed/);
      assert([...mock.listeners.values()].every((listeners) => listeners.size === 1));
    } finally { connection.dispose(); }
  });
  it("does not add a network when the user rejects switching", async () => {
    const mock = mockWallet();
    const rejection = Object.assign(new Error("User rejected"), { code: 4001 });
    const original = mock.ethereum.request;
    mock.ethereum.request = async (args) => {
      if (args.method === "wallet_switchEthereumChain") throw rejection;
      return original(args);
    };
    const connection = walletConnection({ ethereum: mock.ethereum }, "https://rpc.invalid");
    try {
      await assert.rejects(connection.connect(), (e) => e === rejection);
      assert(!mock.calls.includes("wallet_addEthereumChain"));
      assert.equal(connection.address(), null);
    } finally { connection.dispose(); }
  });
  it("keeps cached SDK signers usable when reconnecting the same wallet or returning to it", async () => {
    const mock = mockWallet(target);
    const connection = walletConnection({ ethereum: mock.ethereum }, "https://rpc.invalid");
    try {
      await connection.connect();
      const first = await connection.requireContext();
      await connection.connect();
      const second = await connection.requireContext();
      assert.equal(second.signer.provider, first.signer.provider);
      assert.equal((first.signer.provider as BrowserProvider).destroyed, false);
      mock.changeAccount(b);
      await connection.connect();
      mock.changeAccount(a);
      await connection.connect();
      const returned = await connection.requireContext();
      assert.equal(returned.transportId, first.transportId);
      assert.equal(returned.signer.provider, first.signer.provider);
      assert.equal((first.signer.provider as BrowserProvider).destroyed, false);
    } finally { connection.dispose(); }
  });
});
