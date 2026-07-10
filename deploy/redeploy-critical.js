// Re-launch Phase 5: deploy the critical contracts on the new 2.8B chain.
// Owner of every Ownable contract is transferred to Foundation post-deploy.
//
// Run: PRIVATE_KEY=<deployer> npx hardhat run deploy/redeploy-critical.js --network aere

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(deployer.address);
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(bal), "AERE");
  console.log("ChainId: ", net.chainId.toString());
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  const out = {};

  async function deploy(name, factoryName, args = []) {
    process.stdout.write(`Deploying ${name}... `);
    const F = await ethers.getContractFactory(factoryName);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    const addr = await c.getAddress();
    out[name] = addr;
    console.log(addr);
    return c;
  }

  async function transferToFoundation(c, name) {
    try {
      const tx = await c.transferOwnership(FOUNDATION);
      await tx.wait();
      console.log(`  ↳ ${name} owner -> Foundation`);
    } catch (e) {
      console.log(`  ↳ ${name} no transferOwnership (skip): ${e.shortMessage || e.message}`);
    }
  }

  // 1. WAERE (no deps)
  const waere = await deploy("WAERE", "WAERE");

  // 2. AereTreasury (no deps)
  const treasury = await deploy("AereTreasury", "AereTreasury");
  await transferToFoundation(treasury, "AereTreasury");

  // 3. AereOracle (no deps)
  const oracle = await deploy("AereOracle", "AereOracle");
  await transferToFoundation(oracle, "AereOracle");

  // 4. AereIdentity (no deps; uses its own owner field)
  const identity = await deploy("AereIdentity", "AereIdentity");
  // AereIdentity has its own transferOwnership method
  try {
    const tx = await identity.transferOwnership(FOUNDATION);
    await tx.wait();
    console.log("  ↳ AereIdentity owner -> Foundation");
  } catch (e) {
    console.log("  ↳ AereIdentity transferOwnership failed:", e.shortMessage || e.message);
  }

  // 5. AereFaucet (no deps)
  const faucet = await deploy("AereFaucet", "AereFaucet");
  await transferToFoundation(faucet, "AereFaucet");

  // 6. AereCardEscrow(treasury, identity, requiredClaim)
  const requiredClaim = ethers.id("KYC_TIER_2");
  const escrow = await deploy("AereCardEscrow", "AereCardEscrow", [
    out.AereTreasury, out.AereIdentity, requiredClaim,
  ]);
  await transferToFoundation(escrow, "AereCardEscrow");

  // 7. AereSecurity (no deps)
  const security = await deploy("AereSecurity", "AereSecurity");
  await transferToFoundation(security, "AereSecurity");

  // 8. AereStaking (no deps)
  const staking = await deploy("AereStaking", "AereStaking");
  await transferToFoundation(staking, "AereStaking");

  // 9. AereConsensus (no deps) - was already deployed in failed run, redeploy
  const consensus = await deploy("AereConsensus", "AereConsensus");
  await transferToFoundation(consensus, "AereConsensus");

  // Save manifest
  out.deployedAt = new Date().toISOString();
  out.deployer = deployer.address;
  out.foundation = FOUNDATION;
  out.chainId = 2800;
  fs.writeFileSync("deployments/critical-relaunch.json", JSON.stringify(out, null, 2));
  console.log("\nSaved: deployments/critical-relaunch.json");
  console.log("\nFinal addresses:");
  for (const [k, v] of Object.entries(out)) {
    if (k.match(/^[A-Z]/)) console.log(`  ${k.padEnd(20)} ${v}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
