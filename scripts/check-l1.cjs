// Run only via drun: format L1 sources, run ALL tests, typecheck, and dry-run
// deployment on hardhat. Preserve the disposable spike's generated measurements.
const { spawnSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");

const spikeMeasurements = "test/spike/measurements.json";
const original = readFileSync(spikeMeasurements);
let exitCode = 0;
try {
  const commands = [
    ["prettier", "--write", "contracts/Mirrorhand.sol", "deploy/Mirrorhand.ts", "test/Mirrorhand.ts"],
    ["hardhat", "test"],
    ["tsc", "--noEmit"],
    ["hardhat", "deploy", "--network", "hardhat", "--tags", "Mirrorhand"],
    ["eslint", "deploy/Mirrorhand.ts", "test/Mirrorhand.ts"],
  ];
  for (const args of commands) {
    console.log(`\nCHECK: npx --no-install ${args.join(" ")}`);
    const result = spawnSync("npx", ["--no-install", ...args], {
      stdio: "inherit",
      env: { ...process.env, NO_COLOR: "1" },
    });
    if (result.status !== 0) {
      exitCode = result.status ?? 1;
      break;
    }
  }
} finally {
  writeFileSync(spikeMeasurements, original);
}
process.exitCode = exitCode;
