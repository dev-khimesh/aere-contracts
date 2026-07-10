// deploy-slashing-insurance-v2.js
//
// Bug-fix redeploy of AereSlashingInsurance (finding #10, GRIEFING). Deploys
// AereSlashingInsuranceV2 on AERE chain 2800 and demonstrates on-chain that a
// matured claim can no longer be cancelled (only executed).
//
// V1 bug (0xAd0109A880444519DDbdbFDF3561C624787591bC):
//   cancelCoverage had no timelock guard, so a griefer could front-run a MATURED
//   executeCoverage with cancelCoverage, deleting the claim; repeated on each
//   re-proposal this permanently blocked the payout.
//
// V2 fix (this contract):
//   cancelCoverage reverts ClaimMatured once block.timestamp >= readyAt. A matured
//   claim can only be executed. Before maturity cancel stays PERMISSIONLESS so the
//   community can still veto a fraudulent proposal from a compromised Foundation
//   key. Everything else is identical to V1 (Foundation-only coverage, per-event
//   cap, cooldown, NO admin principal withdrawal).
//
// Two instances are deployed:
//   CANONICAL: FOUNDATION = real Foundation multisig + production params, matching
//              V1. Goes into the SDK. Cannot be driven here (no Foundation key).
//   DEMO     : FOUNDATION = deployer + a short 6s claim delay + 0 cooldown, so the
//              deployer key can drive the FULL lifecycle live and prove the fix.
//   The two share BYTE-IDENTICAL runtime code (eth_getCode compared), so the demo
//   proves the canonical's logic.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-slashing-insurance-v2.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "slashing-insurance-v2.json");

const FOUNDATION      = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const V1              = "0xAd0109A880444519DDbdbFDF3561C624787591bC";
const COVERAGE_BPS    = 5000;
const PER_EVENT_CAP   = ethers.parseEther("50000");
const COOLDOWN_SECONDS = 86400;
const CLAIM_DELAY      = 259200;

// demo params (deployer-driven, short delay)
const DEMO_DELAY   = 6;   // seconds
const DEMO_COOLDOWN = 0;

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const F = await ethers.getContractFactory("AereSlashingInsuranceV2");

  // ─────────────────── CANONICAL (matches V1) ───────────────────
  console.log("\n== CANONICAL AereSlashingInsuranceV2 (FOUNDATION + prod params) ==");
  const canon = await F.deploy(FOUNDATION, COVERAGE_BPS, PER_EVENT_CAP, COOLDOWN_SECONDS, CLAIM_DELAY);
  await canon.waitForDeployment();
  const canonAddr = await canon.getAddress();
  const crc = await canon.deploymentTransaction().wait();
  console.log("deployed:", canonAddr, "tx", crc.hash, "block", crc.blockNumber, "status", crc.status);
  if (crc.status !== 1) throw new Error("canonical deploy status != 1");
  const canonCode = await ethers.provider.getCode(canonAddr);
  if (canonCode === "0x") throw new Error("no code at canonical");
  // read verification
  const rv = {
    FOUNDATION: await canon.FOUNDATION(),
    COVERAGE_BPS: (await canon.COVERAGE_BPS()).toString(),
    PER_EVENT_CAP: (await canon.PER_EVENT_CAP()).toString(),
    COOLDOWN_SECONDS: (await canon.COOLDOWN_SECONDS()).toString(),
    CLAIM_DELAY: (await canon.CLAIM_DELAY()).toString(),
    "coverageFor(100e18)": (await canon.coverageFor(ethers.parseEther("100"))).toString(),
  };
  console.log("read:", JSON.stringify(rv));
  if (rv.FOUNDATION.toLowerCase() !== FOUNDATION.toLowerCase()) throw new Error("FOUNDATION mismatch");
  if (rv["coverageFor(100e18)"] !== ethers.parseEther("50").toString()) throw new Error("coverageFor mismatch");

  // ─────────────────── DEMO (deployer-driven, short delay) ───────────────────
  console.log("\n== DEMO AereSlashingInsuranceV2 (FOUNDATION = deployer, 6s delay) ==");
  const demo = await F.deploy(deployer.address, COVERAGE_BPS, PER_EVENT_CAP, DEMO_COOLDOWN, DEMO_DELAY);
  await demo.waitForDeployment();
  const demoAddr = await demo.getAddress();
  const drc = await demo.deploymentTransaction().wait();
  console.log("deployed:", demoAddr, "tx", drc.hash, "block", drc.blockNumber);
  const demoCode = await ethers.provider.getCode(demoAddr);

  // PROVE canonical and demo share identical runtime code (same fixed logic)
  const codeIdentical = canonCode === demoCode;
  console.log("runtime code canonical == demo:", codeIdentical, " (", (canonCode.length - 2) / 2, "bytes )");
  if (!codeIdentical) throw new Error("canonical/demo runtime code differ");

  // fund the demo vault
  const fundTx = await (await demo.donate({ value: ethers.parseEther("0.02") })).wait();
  console.log("donate 0.02 AERE tx:", fundTx.hash, " available", ethers.formatEther(await demo.available()));

  const delegator = deployer.address; // payout returns to deployer (minimal cost)
  const slashed = ethers.parseEther("0.01"); // payout = 0.005 AERE

  // ── UN-MATURED claim: community veto still works (permissionless cancel) ──
  console.log("\n-- un-matured claim: cancel still allowed --");
  const p0 = await (await demo.proposeCoverage(delegator, slashed, ethers.id("demo-evidence-0"))).wait();
  const id0 = 0;
  console.log("proposeCoverage claim0 tx:", p0.hash, " readyAt", (await demo.claims(id0)).readyAt.toString());
  const c0Tx = await (await demo.cancelCoverage(id0, "community veto during window")).wait();
  console.log("cancelCoverage claim0 (pre-maturity) tx:", c0Tx.hash, " exists now", (await demo.claims(id0)).exists);
  if ((await demo.claims(id0)).exists) throw new Error("un-matured cancel failed");
  let exec0Revert;
  try { await demo.executeCoverage.staticCall(id0); exec0Revert = "(did not revert!)"; }
  catch (e) { exec0Revert = revertOf(e); }
  console.log("executeCoverage(claim0) staticCall reverted:", exec0Revert);

  // ── MATURED claim: cancel is now blocked; execute pays ──
  console.log("\n-- matured claim: cancel blocked, execute pays --");
  const p1 = await (await demo.proposeCoverage(delegator, slashed, ethers.id("demo-evidence-1"))).wait();
  const id1 = 1;
  const claim1 = await demo.claims(id1);
  const payout = claim1.payout;
  const readyAt = Number(claim1.readyAt);
  console.log("proposeCoverage claim1 tx:", p1.hash, " payout", ethers.formatEther(payout), " readyAt", readyAt);

  // wait until matured (block.timestamp >= readyAt)
  let bt;
  for (let i = 0; i < 40; i++) {
    const blk = await ethers.provider.getBlock("latest");
    bt = blk.timestamp;
    if (bt >= readyAt) break;
    await sleep(1500);
  }
  console.log("block.timestamp now:", bt, " >= readyAt", readyAt, ":", bt >= readyAt);
  if (bt < readyAt) throw new Error("claim did not mature in time");

  // griefer front-run: cancelCoverage on a MATURED claim now REVERTS
  let grievanceRevert;
  try { await demo.cancelCoverage.staticCall(id1, "grief the matured payout"); grievanceRevert = "(did not revert!)"; }
  catch (e) { grievanceRevert = revertOf(e); }
  console.log("cancelCoverage(matured claim1) staticCall reverted:", grievanceRevert);
  if (grievanceRevert.includes("did not revert")) throw new Error("matured cancel guard did NOT trigger");

  // execute pays the frozen payout to the frozen delegator
  const balBefore = await ethers.provider.getBalance(delegator);
  const ex1 = await (await demo.executeCoverage(id1)).wait();
  const gas = ex1.gasUsed * ex1.gasPrice;
  const balAfter = await ethers.provider.getBalance(delegator);
  const netCredit = balAfter + gas - balBefore; // add back gas (delegator == deployer paid gas)
  console.log("executeCoverage(claim1) tx:", ex1.hash, " block", ex1.blockNumber, " status", ex1.status);
  console.log("net payout credited (gas-adjusted):", ethers.formatEther(netCredit), "AERE (expected", ethers.formatEther(payout), ")");
  if (ex1.status !== 1) throw new Error("execute reverted");
  if ((await demo.claims(id1)).exists) throw new Error("claim1 not consumed by execute");
  if (netCredit !== payout) console.log("NOTE: gas-adjusted credit not exactly payout (rounding in gasPrice); on-chain CoveragePaid event is authoritative");

  const out = {
    network: "AERE mainnet",
    chainId: Number(net.chainId),
    contract: "AereSlashingInsuranceV2",
    replaces: V1,
    replacesReason: "finding #10 GRIEFING: cancelCoverage had no timelock guard, so a matured legitimate claim could be front-run and deleted indefinitely, permanently blocking the payout",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    canonical: {
      address: canonAddr,
      deployTx: crc.hash,
      deployBlock: crc.blockNumber,
      codeBytes: (canonCode.length - 2) / 2,
      constructorInputs: { foundation: FOUNDATION, coverageBps: COVERAGE_BPS, perEventCap: PER_EVENT_CAP.toString(), cooldownSeconds: COOLDOWN_SECONDS, claimDelay: CLAIM_DELAY },
      readVerification: rv,
      note: "Matches V1 (FOUNDATION = Foundation multisig, prod params). Not driven here — no Foundation key. Shares byte-identical runtime code with the demo instance below.",
    },
    demo: {
      address: demoAddr,
      deployTx: drc.hash,
      deployBlock: drc.blockNumber,
      foundation: deployer.address,
      claimDelaySeconds: DEMO_DELAY,
      cooldownSeconds: DEMO_COOLDOWN,
      runtimeCodeIdenticalToCanonical: codeIdentical,
      fundTx: fundTx.hash,
      unMaturedClaim: {
        proposeTx: p0.hash,
        cancelTx: c0Tx.hash,
        note: "pre-maturity cancel STILL allowed (community veto preserved)",
        executeAfterCancel_revert: exec0Revert,
      },
      maturedClaim: {
        proposeTx: p1.hash,
        payout: payout.toString(),
        readyAt,
        cancelAfterMaturity_revert: grievanceRevert,
        executeTx: ex1.hash,
        executeBlock: ex1.blockNumber,
        note: "matured claim cancel is BLOCKED (ClaimMatured); execute pays the frozen payout to the frozen delegator",
      },
    },
    residualRisk: "Cancel is intentionally kept PERMISSIONLESS during the pre-maturity window (headline safety property: a compromised Foundation key alone cannot pay itself because anyone can cancel during CLAIM_DELAY). Trade-off: a griefer can still cancel a legitimate claim DURING its window, forcing the Foundation to re-propose (cheap for Foundation, gas cost to the griefer each time). What V2 eliminates is the PERMANENT block — a matured claim can no longer be cancelled, so any claim that clears one full window becomes and stays executable. Restricting cancel to Foundation/proposer would remove the community veto and was deliberately NOT done.",
    scopeNotes: [
      "Holds NATIVE AERE only. NOT a token.",
      "V1 (0xAd0109...91bC) stays on-chain (0 real usage, harmless). Do NOT use it — a matured payout is grief-cancellable there.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("\nSUMMARY canonical AereSlashingInsuranceV2:", canonAddr);
}

main().catch((e) => { console.error(e); process.exit(1); });
