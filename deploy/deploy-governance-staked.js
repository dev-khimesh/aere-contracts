// Deploy AereGovernanceStaked — stake-weighted governance.
// Voting power = AERE staked via AereStaking. Replaces the WAERE-balance governance.
//
// Run: PRIVATE_KEY=<deployer> npx hardhat run deploy/deploy-governance-staked.js --network aere

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const AERE_STAKING = "0xAbDb01d9A4f41792129b2654Fb6DDB9689360DEc"; // live AereStaking

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  console.log("ChainId: ", net.chainId.toString());
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  process.stdout.write("Deploying AereGovernanceStaked... ");
  const F = await ethers.getContractFactory("AereGovernanceStaked");
  const c = await F.deploy(AERE_STAKING);
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log(addr);

  const tx = await c.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  ↳ owner -> Foundation");

  const out = {
    AereGovernanceStaked: addr,
    staking: AERE_STAKING,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    foundation: FOUNDATION,
    chainId: 2800,
  };
  fs.writeFileSync("deployments/governance-staked.json", JSON.stringify(out, null, 2));
  console.log("\nSaved: deployments/governance-staked.json");
  console.log("AereGovernanceStaked:", addr);
}

main().catch((e) => { console.error(e); process.exit(1); });
