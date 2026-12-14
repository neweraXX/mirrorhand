// Run only through drun. Preserve exact tool output and wall time for the spike report.
// Hardhat also discovers .cjs files under test/: importing this file must do nothing.
if (require.main === module) {
  const { spawnSync } = require("node:child_process");
  const { writeFileSync, readFileSync } = require("node:fs");
  const mode = process.argv[2];
  if (!["install", "test"].includes(mode)) throw new Error("Expected install or test");
  const command = mode === "install" ? "npm" : "npx";
  const args = mode === "install" ? ["install"] : ["--no-install", "hardhat", "test", ...process.argv.slice(3)];
  const started = Date.now();
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(3);
  const output = `${result.stdout || ""}${result.stderr || ""}\n${mode.toUpperCase()} exit=${result.status} seconds=${seconds}\n`;
  writeFileSync(`test/spike/${mode}-output.txt`, output);
  process.stdout.write(output);
  if (mode === "test") {
    const words = readFileSync("SPIKE-REPORT.md", "utf8").trim().split(/\s+/u).length;
    console.log(`REPORT words=${words} (limit 600)`);
    if (words > 600) process.exit(1);
  }
  process.exit(result.status ?? 1);
}
