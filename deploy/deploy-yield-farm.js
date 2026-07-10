// Deploy AereYieldFarm — MasterChef-style LP staking with native AERE rewards.
// Owner -> Foundation. Reward reserve must be seeded by Foundation
// (fundRewards() with native AERE) before any pool starts paying.

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  process.stdout.write("Deploying AereYieldFarm... ");
  const F = await ethers.getContractFactory("AereYieldFarm");
  const c = await F.deploy();
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log(addr);

  const tx = await c.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  ↳ owner -> Foundation");

  const out = {
    AereYieldFarm: addr,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    foundation: FOUNDATION,
    chainId: 2800,
    note: "Owner = Foundation. Foundation must call addPool(stakeToken, rewardPerSecond) for each LP pool and fund native AERE via fundRewards() or plain transfer."
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/yield-farm.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/yield-farm.json");
}
main().catch((e) => { console.error(e); process.exit(1); });
