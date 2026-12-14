// Verification entry: production UI is owned by another worktree and does not import chain yet.
// Keeping an exported reference forces Vite to bundle the actual browser SDK path.
export { createChainApi } from "../src/chain/index";
export { createSession } from "../src/chain/decrypt";
