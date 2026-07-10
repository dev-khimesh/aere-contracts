// Deploy AereMiningDistributor — Merkle-claim payout for AireFlow subscribers.
// Owner -> Foundation. Foundation funds each epoch from MiningReserve.

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  process.stdout.write("Deploying AereMiningDistributor... ");
  const F = await ethers.getContractFactory("AereMiningDistributor");
  const c = await F.deploy();
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log(addr);

  const tx = await c.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  ↳ owner -> Foundation");

  const out = {
    AereMiningDistributor: addr,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    foundation: FOUNDATION,
    chainId: 2800,
    workflow: [
      "1. Off-chain scheduler walks AereMiningSubscription subscribers, computes per-subscriber AERE payout, builds Merkle tree.",
      "2. Foundation funds the distributor via plain transfer or fundEpoch() with native AERE.",
      "3. Foundation calls postEpoch(root, totalAllocated, claimDeadline) — typical deadline = 60 days.",
      "4. Each subscriber claims via claim(epochId, index, account, amount, proof).",
      "5. After deadline, Foundation calls sweepUnclaimed(epochId) to recover residue."
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/mining-distributor.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/mining-distributor.json");
}
main().catch((e) => { console.error(e); process.exit(1); });
