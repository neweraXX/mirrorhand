import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { writeFileSync } from "node:fs";
import type { ContractTransactionResponse } from "ethers";
import type { MirrorhandSpike } from "../../types";

const measurements: Record<string, unknown> = {};
const randomSamples: unknown[] = [];
const randomInterface = new ethers.Interface([
  "event FheRandBounded(address indexed caller, uint256 upperBound, uint8 randType, bytes16 seed, bytes32 result)",
]);

async function rejected(action: Promise<unknown>): Promise<string> {
  try {
    await action;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("Expected rejection, but operation succeeded");
}

async function measured(name: string, tx: Promise<ContractTransactionResponse>) {
  const receipt = await (await tx).wait();
  if (!receipt) throw new Error("Missing receipt");
  const hcu = fhevm.computeTransactionHCU(receipt);
  measurements[name] = { ...hcu, gasUsed: receipt.gasUsed.toString() };
  console.log(`HCU ${name}: global=${hcu.globalHCU} depth=${hcu.maxHCUDepth} gas=${receipt.gasUsed}`);
  expect(hcu.globalHCU).lessThan(20_000_000);
  expect(hcu.maxHCUDepth).lessThan(5_000_000);
  return receipt;
}

async function fixture() {
  const [a, b, outsider] = await ethers.getSigners();
  const game = (await (await ethers.getContractFactory("MirrorhandSpike")).deploy()) as MirrorhandSpike;
  await game.waitForDeployment();
  const address = await game.getAddress();
  const receipt = await measured("start", game.connect(a).start(a.address, b.address));
  return { game, address, a, b, outsider, receipt };
}

describe("Mirrorhand spike (mock only)", function () {
  this.timeout(120_000);
  before(function () {
    if (!fhevm.isMock) throw new Error("Spike requires local mock; do not run on Sepolia");
  });
  after(function () {
    writeFileSync("test/spike/measurements.json", JSON.stringify({ measurements, randomSamples }, null, 2) + "\n");
  });

  it("Q1 reversed ACL: other player decrypts; owner and outsider are denied", async function () {
    const { game, address, a, b, outsider } = await fixture();
    for (const [owner, viewer] of [
      [a, b],
      [b, a],
    ]) {
      for (let slot = 0; slot < 2; slot++) {
        const handle = await game.cardOf(owner.address, slot);
        const clear = await fhevm.userDecryptEuint(FhevmType.euint8, handle, address, viewer);
        expect(clear).gte(0n).and.lt(16n);
        const error = await rejected(fhevm.userDecryptEuint(FhevmType.euint8, handle, address, owner));
        expect(error).match(/not.*allow|permission|authorized/i);
        await rejected(fhevm.userDecryptEuint(FhevmType.euint8, handle, address, outsider));
        await rejected(fhevm.publicDecrypt([handle]));
        console.log(`ACL owner=${owner.address} slot=${slot}: other=${clear}; owner DENIED: ${error}`);
      }
    }
    console.log("ACL: B decrypts A; A userDecrypt DENIED; A decrypts B; B userDecrypt DENIED");
  });

  it("Q2 four contract-generated bounded random handles per deal, fresh seeds across deals", async function () {
    const allSeeds = new Set<string>();
    const allHandles = new Set<string>();
    for (let round = 0; round < 3; round++) {
      const { game, address, a, b, receipt } = await fixture();
      const events = receipt.logs.flatMap((log) => {
        try {
          const parsed = randomInterface.parseLog(log);
          return parsed ? [parsed] : [];
        } catch {
          return [];
        }
      });
      expect(events.length).eq(4);
      const values: string[] = [];
      const handles: string[] = [];
      for (const [owner, viewer] of [
        [a, b],
        [b, a],
      ]) {
        for (let slot = 0; slot < 2; slot++) {
          const handle = await game.cardOf(owner.address, slot);
          handles.push(handle);
          values.push(String(await fhevm.userDecryptEuint(FhevmType.euint8, handle, address, viewer)));
        }
      }
      for (const event of events) {
        expect(event.args.caller).eq(address);
        expect(event.args.upperBound).eq(16n);
        expect(handles).include(event.args.result);
        allSeeds.add(event.args.seed);
        allHandles.add(event.args.result);
      }
      const sample = { round, transaction: receipt.hash, values, seeds: events.map((e) => e.args.seed), handles };
      randomSamples.push(sample);
      console.log(`RANDOM ${JSON.stringify(sample)}`);
    }
    expect(allSeeds.size).eq(12);
    expect(allHandles.size).eq(12);
  });

  for (const byColor of [true, false]) {
    it(`truthful ${byColor ? "color" : "rank"} hints grant only matching ebools to receiver`, async function () {
      const { game, address, a, b } = await fixture();
      // Mock coprocessor has a shared event cursor: decrypt sequentially.
      const cards: number[] = [];
      for (let slot = 0; slot < 2; slot++) {
        cards.push(
          Number(await fhevm.userDecryptEuint(FhevmType.euint8, await game.cardOf(b.address, slot), address, a)),
        );
      }
      for (let value = 0; value < 4; value++) {
        await measured(byColor ? "hint.color" : "hint.rank", game.connect(a).hint(a.address, byColor, value));
        for (let slot = 0; slot < 2; slot++) {
          const handle = await game.hintOf(b.address, slot);
          const match = await fhevm.userDecryptEbool(handle, address, b);
          expect(match).eq((byColor ? Math.floor(cards[slot] / 4) : cards[slot] % 4) === value);
          await rejected(fhevm.userDecryptEbool(handle, address, a));
          await rejected(fhevm.userDecryptEuint(FhevmType.euint8, await game.cardOf(b.address, slot), address, b));
        }
      }
    });
  }

  it("Q4 public decrypt -> checkSignatures; rejects invalid proof, tampering and both replay forms", async function () {
    const { game, address, a, b } = await fixture();
    const oldHandle = (await game.cardOf(a.address, 0)) as `0x${string}`;
    await rejected(fhevm.publicDecrypt([oldHandle]));
    await measured("play", game.connect(a).play(0));
    expect(await game.pendingHandle()).eq(oldHandle);
    const result = await fhevm.publicDecrypt([oldHandle]);
    const clear = Number(result.clearValues[oldHandle]);
    expect(result.abiEncodedClearValues).eq(ethers.AbiCoder.defaultAbiCoder().encode(["uint8"], [clear]));
    await expect(game.connect(a).finalizePlay(0, clear, "0x00")).reverted;
    await expect(game.connect(a).finalizePlay(0, (clear + 1) % 16, result.decryptionProof)).reverted;
    expect(await game.pendingHandle()).eq(oldHandle);
    expect(await game.lives()).eq(3);
    await expect(game.connect(b).finalizePlay(0, clear, result.decryptionProof)).revertedWith("no pending play");
    await expect(game.connect(a).finalizePlay(1, clear, result.decryptionProof)).revertedWith("wrong slot");
    const color = Math.floor(clear / 4);
    const rank = clear % 4;
    await measured("finalizePlay", game.connect(a).finalizePlay(0, clear, result.decryptionProof));
    expect(await game.fireworks(color)).eq(rank === 0 ? 1 : 0);
    expect(await game.lives()).eq(rank === 0 ? 3 : 2);
    expect(await game.pendingOwner()).eq(ethers.ZeroAddress);
    await expect(game.connect(a).finalizePlay(0, clear, result.decryptionProof)).revertedWith("no pending play");
    const replacement = (await game.cardOf(a.address, 0)) as `0x${string}`;
    expect(replacement).not.eq(oldHandle);
    await fhevm.userDecryptEuint(FhevmType.euint8, replacement, address, b);
    await rejected(fhevm.userDecryptEuint(FhevmType.euint8, replacement, address, a));
    await rejected(fhevm.publicDecrypt([replacement]));
    await measured("play", game.connect(a).play(0));
    await expect(game.connect(a).finalizePlay(0, clear, result.decryptionProof)).reverted;
    const fresh = await fhevm.publicDecrypt([replacement]);
    await measured(
      "finalizePlay",
      game.connect(a).finalizePlay(0, Number(fresh.clearValues[replacement]), fresh.decryptionProof),
    );
    console.log(
      "PUBLIC: valid proof accepted; invalid proof, altered cleartext, duplicate finalize and stale-handle proof DENIED; replacement ACL verified",
    );
  });

  it("rejects impersonated/self-target hints, foreign callbacks, invalid slots and actions while pending", async function () {
    const { game, a, b, outsider } = await fixture();
    await expect(game.connect(a).hint(b.address, true, 0)).revertedWith("wrong giver");
    await expect(game.connect(outsider).hint(outsider.address, true, 0)).revertedWith("not player");
    await expect(game.connect(a).hint(a.address, true, 4)).revertedWith("bad hint");
    await expect(game.connect(outsider).play(0)).revertedWith("not player");
    await expect(game.connect(a).play(2)).revertedWith("bad slot");
    const bHandle = await game.cardOf(b.address, 0);
    await measured("play", game.connect(a).play(0));
    expect(await game.pendingHandle()).not.eq(bHandle);
    await rejected(fhevm.publicDecrypt([bHandle]));
    await expect(game.connect(a).play(1)).revertedWith("play pending");
    await expect(game.connect(b).hint(b.address, false, 0)).revertedWith("play pending");
    await expect(game.connect(a).start(a.address, b.address)).revertedWith("already started");
  });
});
