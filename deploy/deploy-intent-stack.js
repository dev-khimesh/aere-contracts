// Deploy Tier-1.5 intent-based cross-chain stack:
//   AereSpokePool  — Across-style v3 SpokePool (deposit + fill + settlement)
//   AereERC7683    — ERC-7683 IOriginSettler wrapper
//
// Both wire into AereMessenger (Tier 1.4) for cross-chain settlement messages.

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const MESSENGER  = "0xe54c2329f0786CFE3420c566B646148D25477325"; // AereMessenger (Tier 1.4)

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  // 1. AereSpokePool
  process.stdout.write("Deploying AereSpokePool... ");
  const SP = await (await ethers.getContractFactory("AereSpokePool")).deploy(MESSENGER);
  await SP.waitForDeployment();
  const spAddr = await SP.getAddress();
  console.log(spAddr);

  // 2. AereERC7683
  process.stdout.write("Deploying AereERC7683... ");
  const SE = await (await ethers.getContractFactory("AereERC7683")).deploy(spAddr);
  await SE.waitForDeployment();
  const seAddr = await SE.getAddress();
  console.log(seAddr);

  // Transfer SpokePool ownership to Foundation. AereERC7683 is ownerless.
  const tx = await SP.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  AereSpokePool owner -> Foundation");

  const out = {
    AereSpokePool: spAddr,
    AereERC7683: seAddr,
    AereMessenger: MESSENGER,
    foundation: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    nextSteps: [
      "Foundation enrolls remote SpokePool addresses per destination chain via SP.enrollRemoteSpokePool(chainId, bytes32(spokePool))",
      "Foundation enrolls remote routers on AereMessenger (deposits/fills relay through it)",
      "Open PR to across-protocol/contracts to add AERE to the official Across registry",
      "Wait for Across solver network onboarding (~2-4 weeks)",
      "Deploy bridge.html intent UI that calls AereERC7683.open() with EIP-712 user signatures",
      "Until then, the SpokePool is callable directly by integrators that maintain their own solvers"
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/intent-stack.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/intent-stack.json");
}

main().catch((e) => { console.error(e); process.exit(1); });
