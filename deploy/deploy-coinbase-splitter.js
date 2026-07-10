// Deploy Tier-1.8 coinbase splitter:
//   AereCoinbaseSplitter — atomic 37.5% / 62.5% split per call.
//   Points at the already-deployed AereFeeBurnVault (Tier-1.0).
//
// After deploy, each validator runs a forwarder daemon that periodically
// sweeps its coinbase balance into this splitter, making whitepaper §3.3
// "37.5% of all transaction fees are permanently obliterated" measurably
// true via the explorer.

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const BURN_VAULT = "0x696afDF4f814e6Fd6aa45CE14C498ed9375fB2c6";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  process.stdout.write("Deploying AereCoinbaseSplitter... ");
  const S = await (await ethers.getContractFactory("AereCoinbaseSplitter")).deploy(BURN_VAULT);
  await S.waitForDeployment();
  const sAddr = await S.getAddress();
  console.log(sAddr);

  // Transfer ownership to Foundation.
  const tx = await S.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  AereCoinbaseSplitter owner -> Foundation");

  const out = {
    AereCoinbaseSplitter: sAddr,
    burnVault: BURN_VAULT,
    burnBps: 3750, // 37.5% per whitepaper §3.3
    foundation: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    nextSteps: [
      "Deploy aere-coinbase-forwarder Docker container to each of the 3 validator hosts",
      "Forwarder sweeps validator coinbase to splitter every ~5 min (configurable)",
      "Splitter atomically routes 37.5% to AereFeeBurnVault, 62.5% back to validator",
      "Public dashboard at /network-status.html displays totalBurned in real time"
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/coinbase-splitter.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/coinbase-splitter.json");
}

main().catch((e) => { console.error(e); process.exit(1); });
