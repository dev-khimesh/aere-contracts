// Deploy the Week-1 (well — Week 1-2) sAERE flywheel stack:
//   1. WAERE.sol            (canonical AERE wrapper)
//   2. sAERE.sol            (ERC-4626 receipt vault, with 1000 wei dead-share seed)
//   3. AereSink.sol         (immutable 3-bucket router 50/30/20 BURN/BUYBACK/STAKER)
//
// All three are immutable: no admin, no upgrade proxy, no pause. After
// deploy, the wire-up script (wire-fee-sources.js) tells fee sources
// (AereCoinbaseSplitter v1.1, AereFeeMonetization, AereSettlementHub, etc.)
// to dispatch through the AereSink address.
//
// Bps split: 1500/4000/4500  per immediate_build_plan_2026-06-06 + saere_architecture
//   - BURN_BPS       = 1500  (extra burn on top of base 37.5%)
//   - BUYBACK_BPS    = 4000  (non-AERE fees → swap → AereFeeBurnVault)
//   - STAKER_YIELD_BPS = 4500 (rate-bump for sAERE holders)
//   sum = 10000
//
// Max slippage for buyback swaps = 200 bps = 2%.
//
// Reuses the already-deployed AereFeeBurnVault as the BURN_VAULT
// recipient — that contract is immutable and has no withdraw, so once
// AERE lands there it is permanently destroyed.
//
// The AereSwap V2 router address must exist before this script runs;
// if not yet deployed, run scripts/deploy-aere-swap-v2.js first.
//
// Usage:
//   npx hardhat run deploy/deploy-saere-sink-stack.js --network aereMainnet
//
// Reproducible deploy invariants (verified at the end):
//   - WAERE.totalSupply()         == 0
//   - sAERE.totalSupply()         == 1000 (the dead-share seed)
//   - sAERE.asset()               == WAERE
//   - sAERE balance of 0x...dEaD  == 1000
//   - AereSink.AERE()             == WAERE
//   - AereSink.BURN_VAULT()       == AereFeeBurnVault
//   - AereSink.SAERE_VAULT()      == sAERE
//   - AereSink.BURN_BPS() + BUYBACK_BPS() + STAKER_YIELD_BPS() == 10000

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

const FOUNDATION    = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const BURN_VAULT    = "0x696afDF4f814e6Fd6aa45CE14C498ed9375fB2c6";  // AereFeeBurnVault
const DEAD_ADDRESS  = "0x000000000000000000000000000000000000dEaD";
const DEAD_SHARES_SEED_WAERE = 1000n;

// Update once AereSwap V2 router is deployed; set to zero to skip wiring
// and ship a "burn-only" sink stub that anyone can complete later.
const AERESWAP_V2_ROUTER = process.env.AERESWAP_V2_ROUTER || "0x0000000000000000000000000000000000000001";

// Per saere_architecture_2026-06-06 default split.
const BURN_BPS         = 1500;
const BUYBACK_BPS      = 4000;
const STAKER_YIELD_BPS = 4500;
const MAX_SLIPPAGE_BPS = 200;

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();

  console.log("======================================================================");
  console.log("AERE — sAERE + AereSink stack deploy");
  console.log("======================================================================");
  console.log("Network chainId:", net.chainId.toString());
  console.log("Deployer:       ", deployer.address);
  console.log("Balance:        ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) {
    throw new Error("Wrong chain — expected 2800 (AERE mainnet).");
  }
  if (deployer.address.toLowerCase() !== FOUNDATION.toLowerCase()) {
    console.warn(`WARNING: deployer ${deployer.address} != Foundation ${FOUNDATION}. Continuing.`);
  }

  /* ----------------------------------- 1. WAERE ----------------------------------- */

  process.stdout.write("\n[1/3] Deploying WAERE ............................. ");
  const WAERE = await (await ethers.getContractFactory("WAERE")).deploy();
  await WAERE.waitForDeployment();
  const waereAddr = await WAERE.getAddress();
  console.log(waereAddr);
  if ((await WAERE.totalSupply()) !== 0n) throw new Error("WAERE totalSupply expected 0");

  /* ----------------------------------- 2. sAERE ----------------------------------- */

  process.stdout.write("[2/3] Wrapping 1000 wei AERE → WAERE for sAERE seed  ");
  // Deposit 1000 wei AERE into WAERE so we can seed the dead shares.
  const wrapTx = await WAERE.deposit({ value: DEAD_SHARES_SEED_WAERE });
  await wrapTx.wait();
  console.log("ok");

  process.stdout.write("      Approving sAERE address — pre-computing it… ");
  // The sAERE constructor will pull DEAD_SHARES_SEED_WAERE from the deployer.
  // We need to approve(address(sAERE), DEAD_SHARES_SEED_WAERE) BEFORE the
  // constructor runs. We compute the address from the deployer's next nonce
  // (sAERE is the very next contract creation).
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const futureSaereAddr = ethers.getCreateAddress({ from: deployer.address, nonce });
  console.log(futureSaereAddr);

  process.stdout.write("      Approving WAERE → future sAERE address ........ ");
  const approveTx = await WAERE.approve(futureSaereAddr, DEAD_SHARES_SEED_WAERE);
  await approveTx.wait();
  console.log("ok");

  process.stdout.write("      Deploying sAERE ............................... ");
  const sAERE = await (await ethers.getContractFactory("sAERE")).deploy(waereAddr);
  await sAERE.waitForDeployment();
  const saereAddr = await sAERE.getAddress();
  console.log(saereAddr);
  if (saereAddr.toLowerCase() !== futureSaereAddr.toLowerCase()) {
    throw new Error(`sAERE deployed at ${saereAddr} but we predicted ${futureSaereAddr}`);
  }

  // Verify the dead-share seed landed.
  const seedShares = await sAERE.balanceOf(DEAD_ADDRESS);
  if (seedShares !== DEAD_SHARES_SEED_WAERE) {
    throw new Error(`Dead-share seed expected ${DEAD_SHARES_SEED_WAERE}, got ${seedShares}`);
  }
  if ((await sAERE.totalSupply()) !== DEAD_SHARES_SEED_WAERE) {
    throw new Error("sAERE totalSupply expected to equal dead seed.");
  }
  if ((await sAERE.asset()).toLowerCase() !== waereAddr.toLowerCase()) {
    throw new Error("sAERE underlying != WAERE");
  }

  /* ----------------------------------- 3. AereSink ----------------------------------- */

  process.stdout.write("[3/3] Deploying AereSink .......................... ");
  const Sink = await (await ethers.getContractFactory("AereSink")).deploy(
    waereAddr,
    BURN_VAULT,
    saereAddr,
    AERESWAP_V2_ROUTER,
    BURN_BPS,
    BUYBACK_BPS,
    STAKER_YIELD_BPS,
    MAX_SLIPPAGE_BPS
  );
  await Sink.waitForDeployment();
  const sinkAddr = await Sink.getAddress();
  console.log(sinkAddr);

  // Verify all immutables.
  const bps = await Promise.all([Sink.BURN_BPS(), Sink.BUYBACK_BPS(), Sink.STAKER_YIELD_BPS()]);
  const bpsSum = Number(bps[0]) + Number(bps[1]) + Number(bps[2]);
  if (bpsSum !== 10_000) throw new Error(`bps sum ${bpsSum} != 10000`);
  if ((await Sink.AERE()).toLowerCase() !== waereAddr.toLowerCase())       throw new Error("Sink.AERE mismatch");
  if ((await Sink.BURN_VAULT()).toLowerCase() !== BURN_VAULT.toLowerCase()) throw new Error("Sink.BURN_VAULT mismatch");
  if ((await Sink.SAERE_VAULT()).toLowerCase() !== saereAddr.toLowerCase()) throw new Error("Sink.SAERE_VAULT mismatch");

  /* ----------------------------------- output ----------------------------------- */

  console.log("\n======================================================================");
  console.log("DEPLOYED. All invariants verified.");
  console.log("======================================================================");

  const out = {
    chainId: 2800,
    deployer: deployer.address,
    foundation: FOUNDATION,
    blockNumber: await ethers.provider.getBlockNumber(),
    timestamp: Math.floor(Date.now() / 1000),
    addresses: {
      WAERE: waereAddr,
      sAERE: saereAddr,
      AereSink: sinkAddr,
      AereFeeBurnVault_existing: BURN_VAULT,
      AereSwapV2Router: AERESWAP_V2_ROUTER,
    },
    aereSinkConfig: {
      BURN_BPS, BUYBACK_BPS, STAKER_YIELD_BPS, MAX_SLIPPAGE_BPS,
    },
    seed: {
      DEAD_ADDRESS,
      DEAD_SHARES_SEED_WAERE: DEAD_SHARES_SEED_WAERE.toString(),
    },
    nextSteps: [
      "1. Verify contracts on the explorer (sourcify)",
      "2. Run wire-fee-sources.js to point AereCoinbaseSplitter, AereFeeMonetization, etc. at AereSink",
      "3. Submit AereSink + sAERE + WAERE source for Code4rena/Cantina audit contests",
      "4. Pin commit hash & emit on-chain notice referencing saere-classification.pdf hash",
    ],
  };

  const outDir = path.join(__dirname, "..", "deployments", "saere-sink");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `chain-${net.chainId}-deploy.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nDeployment record: ${outPath}`);
  console.log("\nNext: run scripts/sink/wire-fee-sources.js to wire the existing fee sources.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
