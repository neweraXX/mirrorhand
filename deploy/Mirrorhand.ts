import type { DeployFunction } from "hardhat-deploy/types";

// Sepolia credentials/RPC are supplied by the template's HARDHAT_VAR_* variables.
const deployMirrorhand: DeployFunction = async (hre) => {
  const { deployer } = await hre.getNamedAccounts();
  await hre.deployments.deploy("Mirrorhand", {
    from: deployer,
    args: [
      process.env.MIRRORHAND_ACCEPT_WINDOW ?? "900",
      process.env.MIRRORHAND_TURN_WINDOW ?? "600",
      process.env.MIRRORHAND_PENDING_WINDOW ?? "300",
      process.env.MIRRORHAND_TURNS ?? "14",
      process.env.MIRRORHAND_WIN_SCORE ?? "3",
      process.env.MIRRORHAND_MAX_TOKENS ?? "4",
    ],
    log: true,
  });
};

deployMirrorhand.id = "deploy_mirrorhand_v2";
deployMirrorhand.tags = ["Mirrorhand"];
export default deployMirrorhand;
