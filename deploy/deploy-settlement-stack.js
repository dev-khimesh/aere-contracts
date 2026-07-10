// Deploy Tier-1.9 batch-auction MEV-resistant DEX (CoW-style):
//   AereVaultRelayer   — token allowance proxy
//   AereSolverRegistry — permissioned solver allowlist (Phase 1)
//   AereSettlement     — batch atomic settlement contract

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  // 1. AereVaultRelayer
  process.stdout.write("Deploying AereVaultRelayer... ");
  const V = await (await ethers.getContractFactory("AereVaultRelayer")).deploy();
  await V.waitForDeployment();
  const vAddr = await V.getAddress();
  console.log(vAddr);

  // 2. AereSolverRegistry
  process.stdout.write("Deploying AereSolverRegistry... ");
  const R = await (await ethers.getContractFactory("AereSolverRegistry")).deploy();
  await R.waitForDeployment();
  const rAddr = await R.getAddress();
  console.log(rAddr);

  // 3. AereSettlement
  process.stdout.write("Deploying AereSettlement... ");
  const S = await (await ethers.getContractFactory("AereSettlement")).deploy(vAddr, rAddr);
  await S.waitForDeployment();
  const sAddr = await S.getAddress();
  console.log(sAddr);

  // 4. Wire: VaultRelayer's settlement -> AereSettlement
  let tx = await V.setSettlement(sAddr); await tx.wait();
  console.log("  VaultRelayer.settlement -> AereSettlement");

  // 5. Bootstrap solver = deployer (Foundation will rotate to the Foundation solver address).
  tx = await R.addSolver(deployer.address); await tx.wait();
  console.log("  bootstrap solver added:", deployer.address);

  // 6. Transfer ownership of all three to Foundation.
  tx = await V.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  VaultRelayer owner -> Foundation");
  tx = await R.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  SolverRegistry owner -> Foundation");
  tx = await S.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  Settlement owner -> Foundation");

  const out = {
    AereVaultRelayer: vAddr,
    AereSolverRegistry: rAddr,
    AereSettlement: sAddr,
    bootstrapSolver: deployer.address,
    foundation: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    nextSteps: [
      "Foundation rotates bootstrap solver to a dedicated solver address (cold-storable hot wallet on an off-chain host)",
      "Deploy aere-cow-solver Docker container on an off-chain host running the default solver",
      "Order-book API endpoint at api.aere.network/cow stores open orders in aere-explorer-db (separate schema)",
      "Update /swap.html with MEV-protected (intent) toggle alongside direct (AereSwap) mode",
      "Phase 2: add bonded-solver registry for permissionless solver entry"
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/settlement-stack.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/settlement-stack.json");
}
main().catch((e) => { console.error(e); process.exit(1); });
