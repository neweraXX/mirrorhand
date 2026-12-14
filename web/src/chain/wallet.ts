import { BrowserProvider, getAddress, type Signer } from "ethers";
import { CHAIN_ID } from "../config";
import type { ChainOptions, WalletTransport } from "./options";

export interface WalletContext { signer: Signer; address: string; generation: number; transportId: number }
export function walletConnection(opts: ChainOptions, rpcUrl: string) {
  let current: WalletContext | undefined;
  let generation = 0;
  let disposed = false;
  let connecting: Promise<string> | undefined;
  let browser: BrowserProvider | undefined;
  let transport: WalletTransport | undefined;
  let transportId = 0;
  const invalidate = () => { generation++; current = undefined; };
  const bind = (eth: WalletTransport): void => {
    if (transport === eth) return;
    if (transport?.removeListener) {
      for (const event of ["accountsChanged", "chainChanged", "disconnect"]) transport.removeListener(event, invalidate);
    }
    browser?.destroy();
    browser = undefined;
    transport = eth;
    transportId++;
    // Only install removable listeners. dispose() removes all three.
    if (eth.on && eth.removeListener) {
      for (const event of ["accountsChanged", "chainChanged", "disconnect"]) eth.on(event, invalidate);
    }
  };
  const check = (ctx: WalletContext): void => {
    if (disposed || ctx.generation !== generation || current !== ctx) throw new Error("Wallet changed. Reconnect and try again.");
  };
  async function connect(): Promise<string> {
    if (disposed) throw new Error("Chain client is disposed");
    if (connecting) return connecting;
    connecting = (async () => {
      invalidate();
      let signer: Signer;
      if (opts.signer) {
        signer = opts.signer;
        if (!signer.provider || (await signer.provider.getNetwork()).chainId !== BigInt(CHAIN_ID)) throw new Error("Connect a Sepolia signer");
      } else {
        const eth = opts.ethereum ?? (globalThis as typeof globalThis & { ethereum?: WalletTransport }).ethereum;
        if (!eth) throw new Error("Install an Ethereum wallet to continue");
        bind(eth);
        await eth.request({ method: "eth_requestAccounts" });
        const target = `0x${CHAIN_ID.toString(16)}`;
        if (BigInt(await eth.request({ method: "eth_chainId" })) !== BigInt(CHAIN_ID)) {
          try { await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: target }] }); }
          catch (error) {
            if (Number((error as { code?: unknown }).code) !== 4902) throw error;
            await eth.request({ method: "wallet_addEthereumChain", params: [{
              chainId: target, chainName: "Sepolia", nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
              rpcUrls: [rpcUrl], blockExplorerUrls: ["https://sepolia.etherscan.io"],
            }] });
            await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: target }] });
          }
        }
        if (BigInt(await eth.request({ method: "eth_chainId" })) !== BigInt(CHAIN_ID)) throw new Error("Switch your wallet to Sepolia");
        // Cached SDK signers must keep a live provider across A -> B -> A and reconnects.
        browser ??= new BrowserProvider(eth, "any");
        signer = await browser.getSigner();
      }
      const version = generation;
      const address = getAddress(await signer.getAddress());
      if (disposed || generation !== version) throw new Error("Wallet changed while connecting");
      current = { signer, address, generation, transportId };
      return address;
    })().finally(() => { connecting = undefined; });
    return connecting;
  }
  async function requireContext(): Promise<WalletContext> {
    if (!current) throw new Error("Connect your wallet first");
    const ctx = current;
    if (transport) {
      const [chain, accounts] = await Promise.all([
        transport.request({ method: "eth_chainId" }), transport.request({ method: "eth_accounts" }),
      ]);
      if (BigInt(chain) !== BigInt(CHAIN_ID) || !accounts[0] || getAddress(accounts[0]) !== ctx.address) {
        invalidate();
        throw new Error("Wallet changed. Reconnect and try again.");
      }
    }
    check(ctx);
    return ctx;
  }
  return {
    connect, check, requireContext, address: () => current?.address ?? null,
    dispose() {
      disposed = true;
      invalidate();
      if (transport?.removeListener) {
        for (const event of ["accountsChanged", "chainChanged", "disconnect"]) transport.removeListener(event, invalidate);
      }
      browser?.destroy();
    },
  };
}
