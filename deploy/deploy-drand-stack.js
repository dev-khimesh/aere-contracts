// Deploy Tier-1.7 drand verifiable randomness stack:
//   AereRandomnessBeacon — permissionless on-chain drand beacon
//   AereDrandConsumer    — reference consumer (example/library)

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  // 1. AereRandomnessBeacon
  process.stdout.write("Deploying AereRandomnessBeacon... ");
  const B = await (await ethers.getContractFactory("AereRandomnessBeacon")).deploy();
  await B.waitForDeployment();
  const bAddr = await B.getAddress();
  console.log(bAddr);

  // 2. AereDrandConsumer (reference)
  process.stdout.write("Deploying AereDrandConsumer (reference)... ");
  const C = await (await ethers.getContractFactory("AereDrandConsumer")).deploy(bAddr);
  await C.waitForDeployment();
  const cAddr = await C.getAddress();
  console.log(cAddr);

  // 3. Transfer beacon ownership to Foundation (consumer is owner-less).
  const tx = await B.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  AereRandomnessBeacon owner -> Foundation");

  const out = {
    AereRandomnessBeacon: bAddr,
    AereDrandConsumer: cAddr,
    drandChain: "Quicknet (bls-unchained-g1-rfc9380)",
    drandChainHash: "0x52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971",
    drandPeriod: 3,
    drandGenesis: 1692803367,
    foundation: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    notes: [
      "Phase 1: anyone can submit drand rounds, paying their own gas. Signatures verifiable off-chain at api.drand.sh.",
      "Phase 2: enable strictVerifyEnabled to require on-chain BLS pairing verification via EIP-2537 precompiles (post-audit).",
      "Foundation runs ZERO infrastructure. Foundation pays ZERO ongoing cost. Consumers (lottery contracts, NFT mints, fair launches) submit rounds when they need them."
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/drand-stack.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/drand-stack.json");
}

main().catch((e) => { console.error(e); process.exit(1); });
