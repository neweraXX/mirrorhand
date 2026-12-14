import type { Eip1193Provider, Signer } from "ethers";
import type { RelayerConfig } from "@zama-fhe/sdk";

export type WalletTransport = Eip1193Provider & {
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
};
export interface ChainOptions {
  rpcUrl?: string;
  contract?: string;
  signer?: Signer;
  /** Node smoke injects node(); browsers default to web(). */
  relayer?: RelayerConfig;
  relayerUrl?: string;
  fromBlock?: number;
  ethereum?: WalletTransport;
}
