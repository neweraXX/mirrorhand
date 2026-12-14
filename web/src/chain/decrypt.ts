import { ZamaSDK as ConfidentialClient, NotEntitledError, type GenericStorage, type Hex } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { sepolia } from "@zama-fhe/sdk/chains";
import type { Signer } from "ethers";
import type { ChainOptions } from "./options";

export function memoryStorage(): GenericStorage {
  const entries = new Map<string, unknown>();
  return {
    async get<T>(key: string) { return (entries.get(key) as T | undefined) ?? null; },
    async set<T>(key: string, value: T) { entries.set(key, value); },
    async delete(key: string) { entries.delete(key); },
  };
}
export async function createSession(signer: Signer, rpcUrl: string, opts: ChainOptions) {
  // Lazy browser import keeps Node smoke on the injected node() transport.
  const relayer = opts.relayer ?? (await import("@zama-fhe/sdk/web")).web({ debug: false, offloadEncrypt: false });
  const config = createConfig({
    chains: [{ ...sepolia, network: rpcUrl, relayerUrl: opts.relayerUrl ?? "https://relayer.testnet.zama.org" }],
    signer, relayers: { [sepolia.id]: relayer }, storage: memoryStorage(), permitStorage: memoryStorage(),
    telemetry: "off",
  });
  await config.signer?.refreshWalletAccount?.();
  const sdk = new ConfidentialClient(config);
  let inFlight: Promise<void> | undefined;
  return {
    sdk,
    permit(contract: Hex): Promise<void> {
      // grantPermit checks expiry and is idempotent; concurrent callers share the prompt.
      return inFlight ??= sdk.permits.grantPermit([contract]).finally(() => { inFlight = undefined; });
    },
    dispose() { sdk.dispose(); config.signer?.dispose?.(); },
  };
}
export type Session = Awaited<ReturnType<typeof createSession>>;

/** True only for a REAL instance of the class anywhere in the cause chain (a fake object merely named like it does not count). */
function causeChainHas(error: unknown, type: abstract new (...args: never[]) => unknown): boolean {
  const seen = new Set<unknown>();
  for (let e = error; e && typeof e === "object" && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    if (e instanceof type) return true;
  }
  return false;
}

export async function checkOwnAccess(decrypt: () => Promise<unknown>): Promise<{ denied: true; message: string } | { denied: false }> {
  try {
    await decrypt(); // Deliberately discard the result, even if ACL unexpectedly permits it.
    return { denied: false };
  } catch (error) {
    if (causeChainHas(error, NotEntitledError)) return { denied: true, message: "Your own card is private: your wallet has no permission to decrypt it. (A card becomes public only after you play or discard it.)" };
    throw error;
  }
}
