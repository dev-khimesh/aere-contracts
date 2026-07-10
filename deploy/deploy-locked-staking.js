// Deploy AereLockedStaking — fixed-term liquidity-lock staking with 4 tiers.
// Owner -> Foundation. Reward reserve must be seeded by Foundation separately.
//
// Run: PRIVATE_KEY=<deployer> npx hardhat run deploy/deploy-locked-staking.js --network aere

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  console.log("ChainId: ", net.chainId.toString());
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  process.stdout.write("Deploying AereLockedStaking... ");
  const F = await ethers.getContractFactory("AereLockedStaking");
  const c = await F.deploy();
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log(addr);

  const tx = await c.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  ↳ owner -> Foundation");

  const out = {
    AereLockedStaking: addr,
    APY_BPS: [1000, 1500, 2200, 3000],
    DURATIONS_DAYS: [30, 90, 180, 365],
    minStake: "1 AERE",
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    foundation: FOUNDATION,
    chainId: 2800,
  };
  fs.writeFileSync("deployments/locked-staking.json", JSON.stringify(out, null, 2));
  console.log("\nSaved: deployments/locked-staking.json");
  console.log("AereLockedStaking:", addr);
  console.log("\nNEXT: Foundation must seed the reward reserve by sending AERE to", addr);
}

main().catch((e) => { console.error(e); process.exit(1); });
