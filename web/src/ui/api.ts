import type { ChainApi } from '../chain/types';
import { CONTRACT_ADDRESS, RPC_URL } from '../config';

export async function loadChainApi(): Promise<ChainApi> {
  // W1 owns this module. glob permits an honest unavailable state in a W2-only
  // checkout, and bundles the real factory once W1 is merged. No chain internals.
  const modules = import.meta.glob('../chain/index.ts');
  const loader = modules['../chain/index.ts'];
  if (!loader) throw new Error('Live connection is not installed in this build. Try Practice, or open the mock demo.');
  const module = await loader() as { createChainApi: typeof import('../chain/types').createChainApi };
  return module.createChainApi({ contract: CONTRACT_ADDRESS, rpcUrl: RPC_URL });
}
