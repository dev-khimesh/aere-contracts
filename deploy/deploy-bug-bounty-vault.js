// Deploy AereBugBountyVault — perpetual bug-bounty pool paid in AERE (WAERE).
//
// Per immediate_build_plan_2026-06-06:
//   - 4M AERE initial seed from Ecosystem Reserve
//   - 3M AERE refill buffer over Year 1
//   - 2-of-3 multisig triager (Ledger #1/#2/#3 keys)
//   - 20% max single payout (MAX_PAYOUT_BPS = 2000)
//
// Submissions come in via libsodium sealed-box to the triager X25519
// pubkey published at aere.network/bug-bounty (off-chain). The on-chain
// contract is the settlement layer only.
//
// Usage:
//   TRIAGER_MULTISIG=0xabc... npx hardhat run deploy/deploy-bug-bounty-vault.js --network aereMainnet
//
// After deploy, fund the vault by:
//   1. Approve WAERE from Foundation: waere.approve(vaultAddr, 4_000_000n * 10n**18n)
//   2. Call vault.fund(4_000_000 ether)
//   Both should be Ledger-signed transactions.

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();

  console.log("======================================================================");
  console.log("AERE — AereBugBountyVault deploy");
  console.log("======================================================================");
  console.log("Network chainId:", net.chainId.toString());
  console.log("Deployer:       ", deployer.address);

  if (net.chainId !== 2800n) throw new Error("Wrong chain — expected 2800 (AERE mainnet).");

  // Read WAERE address from prior saere-sink deploy record.
  const recordPath = path.join(__dirname, "..", "deployments", "saere-sink", `chain-${net.chainId}-deploy.json`);
  if (!fs.existsSync(recordPath)) {
    throw new Error(`Run deploy-saere-sink-stack.js first; missing ${recordPath}`);
  }
  const prior = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  const waereAddr = prior.addresses.WAERE;
  console.log("Bounty token (WAERE):", waereAddr);

  const triager = process.env.TRIAGER_MULTISIG;
  if (!triager || !ethers.isAddress(triager)) {
    throw new Error("Set TRIAGER_MULTISIG=0x... in env. This must be the 2-of-3 Foundation Safe address.");
  }
  console.log("Triager (2-of-3 multisig):", triager);

  // 20% max single payout — prevents key-compromise drain in one call.
  const MAX_PAYOUT_BPS = 2000;

  process.stdout.write("\nDeploying AereBugBountyVault .................... ");
  const Vault = await (await ethers.getContractFactory("AereBugBountyVault")).deploy(
    waereAddr,
    triager,
    MAX_PAYOUT_BPS
  );
  await Vault.waitForDeployment();
  const vaultAddr = await Vault.getAddress();
  console.log(vaultAddr);

  // Verify immutables.
  if ((await Vault.BOUNTY_TOKEN()).toLowerCase() !== waereAddr.toLowerCase()) throw new Error("BOUNTY_TOKEN mismatch");
  if ((await Vault.MAX_PAYOUT_BPS()) !== BigInt(MAX_PAYOUT_BPS)) throw new Error("MAX_PAYOUT_BPS mismatch");
  if ((await Vault.triager()).toLowerCase() !== triager.toLowerCase()) throw new Error("triager mismatch");

  const out = {
    chainId: 2800,
    deployer: deployer.address,
    foundation: FOUNDATION,
    blockNumber: await ethers.provider.getBlockNumber(),
    timestamp: Math.floor(Date.now() / 1000),
    addresses: {
      AereBugBountyVault: vaultAddr,
      WAERE: waereAddr,
      triager,
    },
    config: {
      MAX_PAYOUT_BPS,
      TRIAGER_TIMELOCK_SECONDS: 14 * 24 * 3600,
    },
    fundingPlan: {
      initialSeed_AERE: 4_000_000,
      year1RefillBuffer_AERE: 3_000_000,
      yearTotal_AERE: 7_000_000,
      fundingSource: "Ecosystem Reserve (560M AERE)",
      fundingTx: "1) WAERE.approve(vault, 4_000_000e18) by Foundation; 2) vault.fund(4_000_000e18) by Foundation",
    },
    submissionEndpoint: "https://aere.network/bug-bounty (libsodium sealed-box encrypted)",
  };

  const outDir = path.join(__dirname, "..", "deployments", "bug-bounty");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `chain-${net.chainId}-deploy.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nDeployment record: ${outPath}`);
  console.log("\nNext: fund vault with 4M WAERE from Ecosystem Reserve (2 txs).");
}

main().catch((err) => { console.error(err); process.exit(1); });
