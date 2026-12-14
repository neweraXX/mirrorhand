// Deployed Mirrorhand on Sepolia (evidence/deploy-sepolia.json). Overridable via Vite env for new deploys.
export const CONTRACT_ADDRESS: string =
  (import.meta as any).env?.VITE_CONTRACT ?? "0xF3dB2969403e10aB9Fd1A56A152F7EA1769D2913";
export const CHAIN_ID = 11155111;
export const RPC_URL: string = (import.meta as any).env?.VITE_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
export const WICK_ADDRESS: string = (import.meta as any).env?.VITE_WICK ?? "0xF63465C7d9cDB141D878f0f5a20c1E694a311177";
export const DISCLAIMER = "This project is not audited, endorsed or operated by Zama. Use at your own risk.";
