// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint8, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig as ProtocolConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Two-player cooperative game. Players can decrypt only the other hand.
contract Mirrorhand is ProtocolConfig {
    enum Status {
        None,
        WaitAccept,
        Active,
        Pending,
        Ended,
        Aborted
    }
    enum Action {
        Play,
        Discard
    }
    enum Outcome {
        None,
        Win,
        Lose
    }

    struct GameView {
        address creator;
        address partner;
        Status status;
        Outcome outcome;
        uint8 turn;
        uint8 lives;
        uint8 tokens;
        uint8 score;
        uint8[4] fireworks;
        uint64 deadline;
    }

    struct PendingView {
        address owner;
        uint8 slot;
        Action action;
        bytes32 handle;
        uint32 slotVersion;
    }

    uint64 public immutable acceptWindow;
    uint64 public immutable turnWindow;
    uint64 public immutable pendingWindow;
    uint8 public immutable turns;
    uint8 public immutable winScore;
    uint8 public immutable maxTokens;
    uint256 public nextGameId = 1;

    mapping(uint256 => GameView) private games;
    mapping(uint256 => PendingView) private pendings;
    mapping(uint256 => mapping(address => euint8[2])) private hands;
    mapping(uint256 => mapping(address => ebool[2])) private hints;
    mapping(uint256 => mapping(address => uint32[2])) private versions;

    event GameCreated(uint256 indexed id, address indexed creator, address indexed partner, uint64 deadline);
    event GameAccepted(uint256 indexed id, uint64 deadline);
    event Hinted(
        uint256 indexed id,
        address indexed giver,
        address indexed receiver,
        bool byColor,
        uint8 value,
        uint8 tokensLeft,
        uint8 turn
    );
    event Declared(
        uint256 indexed id,
        address indexed player,
        uint8 slot,
        Action action,
        bytes32 handle,
        uint64 deadline
    );
    event Resolved(
        uint256 indexed id,
        address indexed player,
        uint8 slot,
        Action action,
        uint8 card,
        bool success,
        uint8 score,
        uint8 lives,
        uint8 tokens,
        uint8 turn
    );
    event GameEnded(uint256 indexed id, Outcome outcome, uint8 score, uint8 lives);
    event Aborted(uint256 indexed id, address indexed by, Status from);

    constructor(
        uint64 acceptWindow_,
        uint64 turnWindow_,
        uint64 pendingWindow_,
        uint8 turns_,
        uint8 winScore_,
        uint8 maxTokens_
    ) {
        require(turns_ >= 2 && turns_ % 2 == 0, "bad turns");
        require(winScore_ >= 1 && winScore_ <= 8, "bad win score");
        require(maxTokens_ >= 1 && maxTokens_ <= 8, "bad max tokens");
        acceptWindow = acceptWindow_;
        turnWindow = turnWindow_;
        pendingWindow = pendingWindow_;
        turns = turns_;
        winScore = winScore_;
        maxTokens = maxTokens_;
    }

    function createGame(address partner) external returns (uint256 id) {
        require(partner != address(0) && partner != msg.sender, "bad partner");
        id = nextGameId++;
        GameView storage g = games[id];
        g.creator = msg.sender;
        g.partner = partner;
        g.status = Status.WaitAccept;
        g.lives = 3;
        g.tokens = maxTokens;
        g.deadline = uint64(block.timestamp) + acceptWindow;
        emit GameCreated(id, msg.sender, partner, g.deadline);
    }

    function acceptGame(uint256 id) external {
        GameView storage g = games[id];
        require(g.status == Status.WaitAccept, "not waiting");
        require(msg.sender == g.partner, "not partner");
        require(block.timestamp <= g.deadline, "accept expired");
        g.status = Status.Active;
        g.deadline = uint64(block.timestamp) + turnWindow;
        for (uint8 slot = 0; slot < 2; slot++) {
            draw(id, g.creator, g.partner, slot);
            draw(id, g.partner, g.creator, slot);
        }
        emit GameAccepted(id, g.deadline);
    }

    function hint(uint256 id, bool byColor, uint8 value) external {
        GameView storage g = games[id];
        requireTurn(g);
        require(g.tokens > 0, "no tokens");
        require(byColor ? value < 4 : value >= 1 && value <= 2, "bad hint");
        address receiver = other(g, msg.sender);
        g.tokens--;
        for (uint8 slot = 0; slot < 2; slot++) {
            euint8 card = hands[id][receiver][slot];
            euint8 field = byColor ? FHE.shr(card, 1) : FHE.add(FHE.and(card, 1), 1);
            ebool result = FHE.eq(field, value);
            hints[id][receiver][slot] = result;
            FHE.allowThis(result);
            FHE.allow(result, receiver);
        }
        advance(id, g);
        emit Hinted(id, msg.sender, receiver, byColor, value, g.tokens, g.turn);
    }

    function declare(uint256 id, uint8 slot, Action action) external {
        GameView storage g = games[id];
        requireTurn(g);
        require(slot < 2, "bad slot");
        euint8 card = hands[id][msg.sender][slot];
        bytes32 handle = euint8.unwrap(card);
        pendings[id] = PendingView(msg.sender, slot, action, handle, versions[id][msg.sender][slot]);
        g.status = Status.Pending;
        g.deadline = uint64(block.timestamp) + pendingWindow;
        FHE.makePubliclyDecryptable(card);
        emit Declared(id, msg.sender, slot, action, handle, g.deadline);
    }

    function resolve(uint256 id, uint8 clearCard, bytes calldata proof) external {
        GameView storage g = games[id];
        PendingView memory p = pendings[id];
        require(g.status == Status.Pending && p.handle != bytes32(0), "not pending");
        require(clearCard < 8, "bad card");
        // Consume the pending entry before calling the protocol verifier. A failed
        // proof rolls back all effects, including this deletion and the deadline.
        delete pendings[id];
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = p.handle;
        FHE.checkSignatures(handles, abi.encode(clearCard), proof);

        bool success;
        if (p.action == Action.Play) {
            uint8 color = clearCard >> 1;
            uint8 rank = (clearCard & 1) + 1;
            success = rank == g.fireworks[color] + 1;
            if (success) {
                g.fireworks[color]++;
                g.score++;
            } else {
                g.lives--;
            }
        } else if (g.tokens < maxTokens) {
            g.tokens++;
        }

        versions[id][p.owner][p.slot]++;
        hints[id][p.owner][p.slot] = ebool.wrap(bytes32(0));
        draw(id, p.owner, other(g, p.owner), p.slot);
        advance(id, g);
        emit Resolved(id, p.owner, p.slot, p.action, clearCard, success, g.score, g.lives, g.tokens, g.turn);
    }

    function claimTimeout(uint256 id) external {
        GameView storage g = games[id];
        Status from = g.status;
        require(from == Status.WaitAccept || from == Status.Active || from == Status.Pending, "not expirable");
        require(block.timestamp > g.deadline, "not expired");
        g.status = Status.Aborted;
        delete pendings[id];
        emit Aborted(id, msg.sender, from);
    }

    function game(uint256 id) external view returns (GameView memory) {
        return games[id];
    }

    function pending(uint256 id) external view returns (PendingView memory) {
        return pendings[id];
    }

    function cardOf(uint256 id, address owner, uint8 slot) external view returns (euint8) {
        requireSlot(id, owner, slot);
        return hands[id][owner][slot];
    }

    function hintOf(uint256 id, address receiver, uint8 slot) external view returns (ebool) {
        requireSlot(id, receiver, slot);
        return hints[id][receiver][slot];
    }

    function requireSlot(uint256 id, address owner, uint8 slot) private view {
        require(slot < 2, "bad slot");
        GameView storage g = games[id];
        require(owner != address(0) && (owner == g.creator || owner == g.partner), "bad owner");
    }

    function requireTurn(GameView storage g) private view {
        require(g.status == Status.Active, "not active");
        require(msg.sender == (g.turn % 2 == 0 ? g.creator : g.partner), "not turn");
    }

    function other(GameView storage g, address owner) private view returns (address) {
        return owner == g.creator ? g.partner : g.creator;
    }

    function draw(uint256 id, address owner, address viewer, uint8 slot) private {
        euint8 card = FHE.randEuint8(8);
        hands[id][owner][slot] = card;
        FHE.allowThis(card);
        FHE.allow(card, viewer);
    }

    function advance(uint256 id, GameView storage g) private {
        g.turn++;
        g.deadline = uint64(block.timestamp) + turnWindow;
        if (g.lives == 0 || g.turn == turns) {
            g.status = Status.Ended;
            g.outcome = g.lives > 0 && g.score >= winScore ? Outcome.Win : Outcome.Lose;
            emit GameEnded(id, g.outcome, g.score, g.lives);
        } else {
            g.status = Status.Active;
        }
    }
}
