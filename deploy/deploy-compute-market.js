// Build-all #4: deploy AereComputeMarket (DePIN compute coordination layer).
// Native-AERE staking/escrow (no new token). owner + arbiter = Foundation.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const E = hre.ethers;
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await E.getSigners();
  console.log("deployer:", deployer.address);
  const M = await E.getContractFactory("AereComputeMarket");
  const m = await M.deploy(FOUNDATION);
  await m.waitForDeployment();
  const addr = await m.getAddress();
  console.log("AereComputeMarket:", addr, "| FOUNDATION:", await m.FOUNDATION());
  await (await m.transferOwnership(FOUNDATION)).wait();
  console.log("owner:", await m.owner());
  const rec = { chainId: 2800, contract: "AereComputeMarket", address: addr, foundation: FOUNDATION,
    note: "DePIN compute coordination layer — native-AERE stake/escrow, off-chain compute + on-chain settlement/disputes. Real GPU supply needs hardware providers.",
    deployer: deployer.address, deployedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "compute-market.json"), JSON.stringify(rec, null, 2));
  console.log("wrote deployments/compute-market.json");
}
main().catch(e => { console.error(e); process.exit(1); });
