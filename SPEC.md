# SPEC Mirrorhand v1 (13/12/2026): giao diện hợp đồng + luật. L1 (contract), L2 (engine/bot) và L3 (web) PHẢI khớp file này. Mâu thuẫn với ARCHITECTURE.md thì file này thắng (nó là bản chi tiết hoá).

## 1. Luật
- 4 màu (0..3) × hạng 1..2. Lá = `euint8 id` 0..7: `color = id >> 1`, `rank = (id & 1) + 1`. Rút `FHE.randEuint8(8)`, có hoàn lại (có thể trùng lá).
- 2 người: `creator` và `partner`. 2 lá/người (slot 0,1). `turns` lượt chung: lượt chẵn là creator, lẻ là partner. `turns >= 2` và chẵn để hai người đi số lượt bằng nhau. 3 mạng. Token gợi ý: bắt đầu `maxTokens`, tối đa `maxTokens`.
- mặc định sản phẩm 14/3/4: `turns=14`, `winScore=3`, `maxTokens=4`.
- Mỗi lượt đúng một hành động của người tới lượt:
  1. `hint(id, byColor, value)`: người tới lượt (giver) gợi ý cho người kia (receiver). `byColor=true`: value ∈ 0..3 (màu); `byColor=false`: value ∈ 1..2 (hạng). Cần `tokens > 0`, `tokens -= 1`. Hợp đồng tính, cho CẢ HAI lá của receiver, một `ebool` "lá có khớp không" (kể cả không khớp), cấp quyền cho contract và receiver. Gợi ý mới của một ô ghi đè gợi ý cũ của ô đó. Sau hint: `turn += 1`, đặt hạn lượt mới.
  2. `declare(id, slot, action)` với `action ∈ {Play=0, Discard=1}`: chỉ ô của chính mình; trạng thái chuyển sang PENDING; lá được `makePubliclyDecryptable`; chốt `pending = {owner, slot, action, handle, slotVersion}`; đặt `deadline = now + pendingWindow`. Không có hành động nào khác hợp lệ khi PENDING ngoài `resolve` và `claimTimeout`.
  3. `resolve(id, clearCard, proof)` (BẤT KỲ AI gọi được): `FHE.checkSignatures([pending.handle], abi.encode(clearCard), proof)` (clearCard là `uint8`, kiểm `< 8`). Play: nếu `rank == fireworks[color] + 1` thì `fireworks[color]++`, `score++` (thành công), sai thì `lives--`. Discard: `tokens = min(tokens+1, maxTokens)`. Rồi rút lá thay cùng ô bằng `FHE.randEuint8(8)`, cấp quyền cho contract và đối tác của chủ ô (KHÔNG cấp cho chủ ô), `slotVersion++`, xoá gợi ý của ô đó (đặt handle ebool về 0). Sau đó `turn += 1`, status ACTIVE (trừ khi kết thúc), đặt hạn lượt mới.
- Kết thúc ngay khi `lives == 0` → ENDED, outcome Lose. Hoặc sau đủ `turns` lượt (`turn == turns`) → ENDED: outcome Win nếu `lives > 0 && score >= winScore`, ngược lại Lose. `score` tối đa 8 (4 màu × 2).

## 2. Trạng thái và hạn (hằng số truyền vào constructor; mặc định 900/600/300 giây)
`enum Status { None, WaitAccept, Active, Pending, Ended, Aborted }`. Constructor `(uint64 acceptWindow, uint64 turnWindow, uint64 pendingWindow, uint8 turns, uint8 winScore, uint8 maxTokens)` đặt các giá trị immutable cho toàn deployment. Kiểm `turns >= 2` và chẵn, `1 <= winScore <= 8`, `1 <= maxTokens <= 8`; cấu hình sai revert. Deploy mặc định `900/600/300/14/3/4` (ba hạn tính bằng giây).

Deploy `deploy/Mirrorhand.ts` cho phép ghi đè bằng `MIRRORHAND_ACCEPT_WINDOW`, `MIRRORHAND_TURN_WINDOW`, `MIRRORHAND_PENDING_WINDOW`, `MIRRORHAND_TURNS`, `MIRRORHAND_WIN_SCORE`, `MIRRORHAND_MAX_TOKENS`.
| Hàm | Ai gọi | Điều kiện | Kết quả |
|---|---|---|---|
| `createGame(address partner) returns (uint256 id)` | bất kỳ | `partner != 0 && partner != msg.sender` | WaitAccept; `deadline = now+acceptWindow`; id tăng dần từ 1 |
| `acceptGame(uint256 id)` | đúng `partner` | WaitAccept, `now <= deadline`, 1 lần | Active; chia bài (4 lá); `deadline = now+turnWindow`; turn=0 |
| `hint` | người tới lượt | Active, `tokens>0`, value hợp lệ | như mục 1 |
| `declare` | người tới lượt | Active, slot<2 | Pending |
| `resolve` | bất kỳ | Pending, proof hợp lệ, xử lý đúng 1 lần | như mục 1 |
| `claimTimeout(uint256 id)` | bất kỳ | status ∈ {WaitAccept, Active, Pending} và `now > deadline` | Aborted; xoá pending; bất biến |
ENDED/ABORTED bất biến: mọi hàm khác revert. Hạn chỉ được đặt lại bởi hành động hợp lệ (proof sai/revert không gia hạn). `resolve` sau Aborted revert. Trạng thái và pending tách theo `id` (không biến toàn cục).

## 3. ABI chính xác (Solidity)
```solidity
enum Status { None, WaitAccept, Active, Pending, Ended, Aborted }
enum Action { Play, Discard }
enum Outcome { None, Win, Lose }
struct GameView {
  address creator; address partner; Status status; Outcome outcome;
  uint8 turn; uint8 lives; uint8 tokens; uint8 score; uint8[4] fireworks; uint64 deadline;
}
struct PendingView { address owner; uint8 slot; Action action; bytes32 handle; uint32 slotVersion; }

constructor(uint64 acceptWindow, uint64 turnWindow, uint64 pendingWindow, uint8 turns, uint8 winScore, uint8 maxTokens);
function turns() external view returns (uint8);
function winScore() external view returns (uint8);
function maxTokens() external view returns (uint8);

function createGame(address partner) external returns (uint256 id);
function acceptGame(uint256 id) external;
function hint(uint256 id, bool byColor, uint8 value) external;
function declare(uint256 id, uint8 slot, Action action) external;
function resolve(uint256 id, uint8 clearCard, bytes calldata proof) external;
function claimTimeout(uint256 id) external;

function game(uint256 id) external view returns (GameView memory);
function pending(uint256 id) external view returns (PendingView memory);
function cardOf(uint256 id, address owner, uint8 slot) external view returns (euint8);   // handle; quyền giải mã: đối tác + contract (KHÔNG owner)
function hintOf(uint256 id, address receiver, uint8 slot) external view returns (ebool); // handle zero = chưa có gợi ý cho ô này
function nextGameId() external view returns (uint256);

event GameCreated(uint256 indexed id, address indexed creator, address indexed partner, uint64 deadline);
event GameAccepted(uint256 indexed id, uint64 deadline);
event Hinted(uint256 indexed id, address indexed giver, address indexed receiver, bool byColor, uint8 value, uint8 tokensLeft, uint8 turn);
event Declared(uint256 indexed id, address indexed player, uint8 slot, Action action, bytes32 handle, uint64 deadline);
event Resolved(uint256 indexed id, address indexed player, uint8 slot, Action action, uint8 card, bool success, uint8 score, uint8 lives, uint8 tokens, uint8 turn);
event GameEnded(uint256 indexed id, Outcome outcome, uint8 score, uint8 lives);
event Aborted(uint256 indexed id, address indexed by, Status from);
```
- Import cấu hình: dùng lớp cấu hình trong `@fhevm/solidity/config/ZamaConfig.sol` như spike (bản 0.11.1). Tên contract `Mirrorhand`. KHÔNG dùng chữ "Zama" trong tên contract/biến/UI (chỉ được xuất hiện ở import thư viện).
- Không log plaintext chưa reveal trong event. Hình dạng giao dịch không phụ thuộc giá trị mã hoá (không rẽ nhánh theo plaintext; `FHE.select` cho phần mã hoá).

## 4. Test bắt buộc (L1, mock hardhat)
Mọi dòng bảng mục 2 (đúng + sai người + sai trạng thái + hết hạn); ACL: owner không giải mã được lá mình, partner được, ví lạ không; hint (cả màu và hạng, kể cả không khớp), ghi đè gợi ý, xoá gợi ý khi rút thay; declare sai người/sai lượt/slot ≥2/khi PENDING; resolve: proof sai, clear sai, lặp, ai cũng gọi được, sau Aborted; thắng/thua đủ nhánh (hết mạng, hết `turns` lượt dưới/đạt `winScore`); claimTimeout ở cả 3 trạng thái + sau Ended revert; hai ván xen kẽ không lẫn trạng thái; giữ regression 12/3/3, thêm ván đủ 14 lượt, token ban đầu/tối đa 4, ngưỡng thắng 2 và 3, constructor sai và getter; báo HCU từng hàm (bảng cuối file báo cáo).

## 5. Engine TS (L2) phản chiếu đúng mục 1–2
`engine/` thuần TS, không phụ thuộc chain: `GameState` (public: status, turn, lives, tokens, score, fireworks; secret: hands) + hàm `hint`, `declare+resolve` gộp thành `play/discard` cho mô phỏng, `isOver`. RNG có seed (xorshift/mulberry32) để tái lập. Test khớp bảng luật (mỗi quy tắc một test).
**Bot chuẩn (cũng là chính sách của Wick):** giữ với mỗi ô của MÌNH tập ứng viên id (bắt đầu 0..7), thu hẹp theo mọi gợi ý đã nhận (khớp/không khớp) kể từ lần rút thay gần nhất; và loại trừ không dùng thông tin ngoài (không nhìn lá của mình). Thứ tự quyết định mỗi lượt: (1) nếu có ô mà MỌI ứng viên đều là lá đánh được (rank == fireworks[color]+1) thì Play ô đó; (2) nếu `tokens>0` và có cách gợi ý (màu/hạng) mà giúp đối tác có ô thành "chắc chắn đánh được" hoặc "chắc chắn không đánh được" mà đối tác chưa biết, thì Hint (ưu tiên cái làm lộ lá đánh được); (3) còn lại Discard ô có xác suất đánh được thấp nhất (dùng tập ứng viên, hoà thì ô 0). Mô phỏng 10.000 ván seed cố định `0x1262026`, ghi `evidence/sim.json` (điểm TB, % ván ≥3 điểm, phân bố điểm, % thua do hết mạng, số lượt bỏ TB). Baseline Codex đã báo (CHƯA ai kiểm): TB 2,75 điểm; 65,65% đạt ≥3. Hãy báo số bạn đo được và nói rõ có khớp không.

## 6. Wick (L2, Node, ngoài trình duyệt)
`bot/wick.ts`: quan sát chain (event), tự `acceptGame` cho ván có `partner == địa chỉ Wick` (giới hạn tối đa N=3 ván đang chạy), giải mã lá của đối tác bằng `@zama-fhe/sdk` (xem mẫu ở `scripts/sepolia/spike.ts`), dùng chính sách mục 5 cho mỗi lượt của Wick, gọi `declare`; khi thấy PENDING thì tự lấy `decryptPublicValues` và gọi `resolve` (ai cũng gọi được; Wick giúp cả ván của người chơi nếu pending kẹt); khi hạn quá thì gọi `claimTimeout`. Khoá đọc từ biến môi trường `WICK_PK` (KHÔNG ghi log), RPC từ `SEPOLIA_RPC_URL`. Không có API trả plaintext bài người chơi; cache giải mã trong bộ nhớ riêng; chỉ một endpoint HTTP `/health` (online, số ván đang chạy, địa chỉ). Khởi động lại phải đọc chain để phục hồi (quét ván có partner==Wick ở trạng thái WaitAccept/Active/Pending). Retry giải mã có giới hạn (3 s/lần, tối đa 90 s) khi gặp `AclUserDecryptionError`/`AclPublicDecryptionError` (xem retryAcl ở spike.ts). Với mô phỏng/test, Wick tách phần quyết định (thuần, trong engine) khỏi phần I/O (chain) để test được không cần mạng.
