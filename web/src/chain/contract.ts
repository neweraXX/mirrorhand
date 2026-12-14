// Copied from bot/abi.ts, checked against SPEC §3; keep both copies in sync.
import { Interface } from "ethers";

export const DEPLOY_BLOCK = 12328217;
export const ABI = [
  "function turns() view returns (uint8)",
  "function winScore() view returns (uint8)",
  "function maxTokens() view returns (uint8)",
  "function createGame(address partner) returns (uint256 id)",
  "function acceptGame(uint256 id)",
  "function hint(uint256 id, bool byColor, uint8 value)",
  "function declare(uint256 id, uint8 slot, uint8 action)",
  "function resolve(uint256 id, uint8 clearCard, bytes proof)",
  "function claimTimeout(uint256 id)",
  "function game(uint256 id) view returns (tuple(address creator,address partner,uint8 status,uint8 outcome,uint8 turn,uint8 lives,uint8 tokens,uint8 score,uint8[4] fireworks,uint64 deadline))",
  "function pending(uint256 id) view returns (tuple(address owner,uint8 slot,uint8 action,bytes32 handle,uint32 slotVersion))",
  "function cardOf(uint256 id,address owner,uint8 slot) view returns (bytes32)",
  "function hintOf(uint256 id,address receiver,uint8 slot) view returns (bytes32)",
  "function nextGameId() view returns (uint256)",
  "event GameCreated(uint256 indexed id,address indexed creator,address indexed partner,uint64 deadline)",
  "event GameAccepted(uint256 indexed id,uint64 deadline)",
  "event Hinted(uint256 indexed id,address indexed giver,address indexed receiver,bool byColor,uint8 value,uint8 tokensLeft,uint8 turn)",
  "event Declared(uint256 indexed id,address indexed player,uint8 slot,uint8 action,bytes32 handle,uint64 deadline)",
  "event Resolved(uint256 indexed id,address indexed player,uint8 slot,uint8 action,uint8 card,bool success,uint8 score,uint8 lives,uint8 tokens,uint8 turn)",
  "event GameEnded(uint256 indexed id,uint8 outcome,uint8 score,uint8 lives)",
  "event Aborted(uint256 indexed id,address indexed by,uint8 from)",
] as const;
export const contractInterface = new Interface(ABI);
