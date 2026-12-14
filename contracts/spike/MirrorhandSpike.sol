// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint8, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig as ProtocolConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Disposable two-player experiment. No turn/deck/hint-token rules.
contract MirrorhandSpike is ProtocolConfig {
    address public playerA;
    address public playerB;
    uint8 public lives = 3;
    uint8[4] public fireworks;
    mapping(address => euint8[2]) private hands;
    mapping(address => ebool[2]) private matches;

    address public pendingOwner;
    uint8 public pendingSlot;
    bytes32 public pendingHandle;

    event PlayFinalized(address indexed owner, uint8 slot, uint8 card, bool success);

    modifier player() {
        require(msg.sender == playerA || msg.sender == playerB, "not player");
        _;
    }

    modifier ready() {
        require(pendingOwner == address(0), "play pending");
        require(lives > 0, "game over");
        _;
    }

    function start(address a, address b) external {
        require(playerA == address(0), "already started");
        require(a != address(0) && b != address(0) && a != b, "bad players");
        require(msg.sender == a || msg.sender == b, "not player");
        playerA = a;
        playerB = b;
        for (uint8 i = 0; i < 2; i++) {
            draw(a, b, i);
            draw(b, a, i);
        }
    }

    function cardOf(address owner, uint8 slot) external view returns (euint8) {
        require(slot < 2, "bad slot");
        return hands[owner][slot];
    }

    function hintOf(address receiver, uint8 slot) external view returns (ebool) {
        require(slot < 2, "bad slot");
        return matches[receiver][slot];
    }

    // Receiver is structurally the other player; callers cannot target their own hand.
    function hint(address giver, bool byColor, uint8 value) external player ready {
        require(giver == msg.sender, "wrong giver");
        require(value < 4, "bad hint");
        address receiver = other(giver);
        for (uint8 i = 0; i < 2; i++) {
            euint8 field = byColor ? FHE.shr(hands[receiver][i], 2) : FHE.and(hands[receiver][i], 3);
            ebool result = FHE.eq(field, value);
            matches[receiver][i] = result;
            FHE.allowThis(result);
            FHE.allow(result, receiver);
        }
    }

    function play(uint8 slot) external player ready {
        require(slot < 2, "bad slot");
        pendingOwner = msg.sender;
        pendingSlot = slot;
        pendingHandle = euint8.unwrap(hands[msg.sender][slot]);
        FHE.makePubliclyDecryptable(hands[msg.sender][slot]);
    }

    function finalizePlay(uint8 slot, uint8 clearCard, bytes calldata proof) external player {
        require(pendingOwner == msg.sender && pendingHandle != bytes32(0), "no pending play");
        require(slot == pendingSlot, "wrong slot");
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = pendingHandle;
        FHE.checkSignatures(handles, abi.encode(clearCard), proof);
        require(clearCard < 16, "bad card");
        uint8 color = clearCard / 4;
        uint8 rank = clearCard % 4;
        bool success = rank == fireworks[color];
        if (success) fireworks[color]++;
        else lives--;
        delete pendingOwner;
        delete pendingHandle;
        delete pendingSlot;
        draw(msg.sender, other(msg.sender), slot);
        emit PlayFinalized(msg.sender, slot, clearCard, success);
    }

    function other(address owner) private view returns (address) {
        return owner == playerA ? playerB : playerA;
    }

    function draw(address owner, address viewer, uint8 slot) private {
        // Upper bound (exclusive), not bit count. Duplicates are valid draws.
        euint8 card = FHE.randEuint8(16);
        hands[owner][slot] = card;
        FHE.allowThis(card);
        FHE.allow(card, viewer);
    }
}
