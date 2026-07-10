// Deploy Tier-1.4 cross-chain messaging stack:
//   AereMessenger    — Hyperlane Mailbox-compatible cross-chain message bus
//   AereIGP          — Interchain Gas Paymaster for outbound message gas fees
//
// AereWarpRoute deployments are per-token and happen as a follow-up via
// the AereWarpRouteFactory pattern, once we have remote-chain counterparties
// negotiated.
//
// Owners → Foundation. Validator set is bootstrapped with the deployer
// address as a single signer; Foundation will rotate this and add real
// validators via addValidator() / setThreshold().

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const AERE_DOMAIN = 2800; // = chain ID

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  // 1. AereMessenger
  process.stdout.write("Deploying AereMessenger... ");
  const M = await (await ethers.getContractFactory("AereMessenger")).deploy(AERE_DOMAIN);
  await M.waitForDeployment();
  const mAddr = await M.getAddress();
  console.log(mAddr);

  // 2. AereIGP
  process.stdout.write("Deploying AereIGP... ");
  const I = await (await ethers.getContractFactory("AereIGP")).deploy(FOUNDATION);
  await I.waitForDeployment();
  const iAddr = await I.getAddress();
  console.log(iAddr);

  // 3. Bootstrap validator set with deployer (Foundation will rotate).
  let tx;
  tx = await M.addValidator(deployer.address); await tx.wait();
  console.log("  bootstrapped validator: deployer (will be rotated)");

  tx = await M.setDefaultHook(iAddr); await tx.wait();
  console.log("  default hook set -> AereIGP");

  // 4. Transfer ownership to Foundation.
  tx = await M.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  AereMessenger owner -> Foundation");
  tx = await I.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  AereIGP owner -> Foundation");

  const out = {
    AereMessenger: mAddr,
    AereIGP: iAddr,
    localDomain: AERE_DOMAIN,
    bootstrapValidator: deployer.address,
    threshold: 1,
    foundation: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    nextSteps: [
      "Foundation rotates validator set: remove bootstrap address, add real validators, setThreshold(N)",
      "Foundation configures destinations on AereIGP: gasOverhead per chain + gasPriceQuote in AERE",
      "Deploy AereWarpRoute instances per asset (one collateral on origin, one synthetic on AERE)",
      "Open PR to hyperlane-xyz/hyperlane-registry to register AERE chain 2800",
      "Run AereMessenger validator + relayer Docker containers on an off-chain host",
      "Update website-dist/bridge.html to use AereWarpRoute deposits"
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/bridge-stack.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/bridge-stack.json");
}

main().catch((e) => { console.error(e); process.exit(1); });
