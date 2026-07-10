// demonstrate-slashing-v2.js
//
// Demonstrates the finding #10 fix on the ALREADY-DEPLOYED AereSlashingInsuranceV2
// instances (no redeploy). Drives the full claim lifecycle on the deployer-owned
// DEMO instance and proves the CANONICAL instance shares the SAME fixed logic by
// comparing runtime code at every non-immutable byte.
//
//   CANONICAL 0x86430e5D743787cA0b074a7ec69AF84840E7485C (FOUNDATION + prod params)
//   DEMO      0xaDb206634622bEe926879Ae10ee03C7a1e198E38 (FOUNDATION = deployer, 6s delay)
//
// A contract with `immutable` config bakes those values directly into the runtime
// bytecode, so the two instances legitimately differ ONLY in the immutable slots.
// The compiled artifact's deployedBytecode has those slots as 0x00; we assert the
// two on-chain codes are byte-identical at every position the artifact is NON-zero
// (all logic), and that every differing byte falls in an artifact-zero (immutable)
// slot. That proves the executable LOGIC is identical.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/demonstrate-slashing-v2.js --network aere

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;

const OUT = path.join(__dirname, "..", "deployments", "slashing-insurance-v2.json");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const V1         = "0xAd0109A880444519DDbdbFDF3561C624787591bC";
const CANON      = "0x86430e5D743787cA0b074a7ec69AF84840E7485C";
const CANON_DEPLOY_TX = "0x677d559c6c4db70a23785df634bc780c02f4650f75bb879469604740e955b212";
const CANON_BLOCK = 8899939;
// A fresh deployer-owned DEMO instance with a 90s claim delay is deployed below, so
// the un-matured cancel window is comfortably longer than tx-confirmation latency
// (the chain runs confirmations:2). The earlier 6s demo (0xaDb2066…8E38) matured
// during confirmation latency; it stays on-chain as a harmless throwaway.
const DEMO_DELAY = 90;   // seconds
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
  if (net.chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const canon = await ethers.getContractAt("AereSlashingInsuranceV2", CANON);

  // ── deploy a fresh deployer-owned DEMO instance (90s delay) ──
  console.log("\n== deploy fresh DEMO AereSlashingInsuranceV2 (FOUNDATION = deployer, 90s delay) ==");
  const F = await ethers.getContractFactory("AereSlashingInsuranceV2");
  const demo = await F.deploy(deployer.address, 5000, ethers.parseEther("50000"), DEMO_COOLDOWN, DEMO_DELAY);
  await demo.waitForDeployment();
  const DEMO = await demo.getAddress();
  const demoRc = await demo.deploymentTransaction().wait();
  const DEMO_DEPLOY_TX = demoRc.hash;
  const DEMO_BLOCK = demoRc.blockNumber;
  console.log("demo deployed:", DEMO, "tx", DEMO_DEPLOY_TX, "block", DEMO_BLOCK, "status", demoRc.status);
  if (demoRc.status !== 1) throw new Error("demo deploy status != 1");

  // ── read-verify canonical ──
  const rv = {
    FOUNDATION: await canon.FOUNDATION(),
    COVERAGE_BPS: (await canon.COVERAGE_BPS()).toString(),
    PER_EVENT_CAP: (await canon.PER_EVENT_CAP()).toString(),
    COOLDOWN_SECONDS: (await canon.COOLDOWN_SECONDS()).toString(),
    CLAIM_DELAY: (await canon.CLAIM_DELAY()).toString(),
    "coverageFor(100e18)": (await canon.coverageFor(ethers.parseEther("100"))).toString(),
  };
  console.log("canonical reads:", JSON.stringify(rv));
  if (rv.FOUNDATION.toLowerCase() !== FOUNDATION.toLowerCase()) throw new Error("FOUNDATION mismatch");

  // ── rigorous logic-identity: same code at every non-immutable byte ──
  const art = await hre.artifacts.readArtifact("AereSlashingInsuranceV2");
  const ref = art.deployedBytecode.slice(2);
  const cc = (await ethers.provider.getCode(CANON)).slice(2);
  const dc = (await ethers.provider.getCode(DEMO)).slice(2);
  let logicIdentical = cc.length === dc.length && cc.length === ref.length;
  let immutableDiffBytes = 0, logicDiffBytes = 0;
  if (logicIdentical) {
    for (let i = 0; i < cc.length; i += 2) {
      const refB = ref.substr(i, 2), cB = cc.substr(i, 2), dB = dc.substr(i, 2);
      if (cB !== dB) {
        if (refB === "00") immutableDiffBytes++;      // expected: immutable slot
        else { logicDiffBytes++; logicIdentical = false; } // would be a real logic diff
      }
    }
  }
  console.log("logic byte-identical (non-immutable):", logicIdentical,
              " immutableDiffBytes:", immutableDiffBytes, " logicDiffBytes:", logicDiffBytes,
              " codeBytes:", cc.length / 2);
  if (!logicIdentical) throw new Error("canonical/demo differ OUTSIDE immutable slots");

  // ── drive the demo lifecycle ──
  const fundTx = await (await demo.donate({ value: ethers.parseEther("0.02") })).wait();
  console.log("\ndonate 0.02 AERE tx:", fundTx.hash, " available", ethers.formatEther(await demo.available()));

  const delegator = deployer.address;
  const slashed = ethers.parseEther("0.01"); // payout 0.005

  // UN-MATURED: community veto still works
  console.log("\n-- un-matured claim: cancel still allowed --");
  const p0 = await (await demo.proposeCoverage(delegator, slashed, ethers.id("demo-evidence-0"))).wait();
  console.log("proposeCoverage claim0 tx:", p0.hash, " readyAt", (await demo.claims(0)).readyAt.toString());
  const c0 = await (await demo.cancelCoverage(0, "community veto during window")).wait();
  console.log("cancelCoverage claim0 (pre-maturity) tx:", c0.hash, " exists", (await demo.claims(0)).exists);
  if ((await demo.claims(0)).exists) throw new Error("un-matured cancel failed");
  let exec0Revert;
  try { await demo.executeCoverage.staticCall(0); exec0Revert = "(did not revert!)"; }
  catch (e) { exec0Revert = revertOf(e); }
  console.log("executeCoverage(claim0) staticCall reverted:", exec0Revert);

  // MATURED: cancel blocked, execute pays
  console.log("\n-- matured claim: cancel blocked, execute pays --");
  const p1 = await (await demo.proposeCoverage(delegator, slashed, ethers.id("demo-evidence-1"))).wait();
  const claim1 = await demo.claims(1);
  const payout = claim1.payout;
  const readyAt = Number(claim1.readyAt);
  console.log("proposeCoverage claim1 tx:", p1.hash, " payout", ethers.formatEther(payout), " readyAt", readyAt);

  let bt;
  for (let i = 0; i < 90; i++) {
    bt = (await ethers.provider.getBlock("latest")).timestamp;
    if (bt >= readyAt) break;
    await sleep(2000);
  }
  console.log("block.timestamp:", bt, " matured:", bt >= readyAt);
  if (bt < readyAt) throw new Error("claim did not mature");

  let grievanceRevert;
  try { await demo.cancelCoverage.staticCall(1, "grief the matured payout"); grievanceRevert = "(did not revert!)"; }
  catch (e) { grievanceRevert = revertOf(e); }
  console.log("cancelCoverage(matured claim1) staticCall reverted:", grievanceRevert);
  if (grievanceRevert.includes("did not revert")) throw new Error("matured cancel guard did NOT trigger");

  const before = await ethers.provider.getBalance(delegator);
  const ex1 = await (await demo.executeCoverage(1)).wait();
  const gas = ex1.gasUsed * ex1.gasPrice;
  const after = await ethers.provider.getBalance(delegator);
  console.log("executeCoverage(claim1) tx:", ex1.hash, " block", ex1.blockNumber, " status", ex1.status);
  console.log("net payout credited (gas-adjusted):", ethers.formatEther(after + gas - before), "AERE (expected", ethers.formatEther(payout), ")");
  if (ex1.status !== 1) throw new Error("execute reverted");
  if ((await demo.claims(1)).exists) throw new Error("claim1 not consumed");

  const out = {
    network: "AERE mainnet",
    chainId: Number(net.chainId),
    contract: "AereSlashingInsuranceV2",
    replaces: V1,
    replacesReason: "finding #10 GRIEFING: cancelCoverage had no timelock guard, so a matured legitimate claim could be front-run and deleted indefinitely, permanently blocking the payout",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    canonical: {
      address: CANON,
      deployTx: CANON_DEPLOY_TX,
      deployBlock: CANON_BLOCK,
      codeBytes: cc.length / 2,
      constructorInputs: { foundation: FOUNDATION, coverageBps: 5000, perEventCap: ethers.parseEther("50000").toString(), cooldownSeconds: 86400, claimDelay: 259200 },
      readVerification: rv,
      note: "Matches V1 (FOUNDATION = Foundation multisig, prod params). Not driven here — no Foundation key.",
    },
    logicIdentityProof: {
      method: "compare eth_getCode(canonical) vs eth_getCode(demo) at every byte where the compiled artifact deployedBytecode is non-zero (all executable logic); the only differing bytes fall in artifact-zero immutable slots",
      logicByteIdentical: logicIdentical,
      immutableDiffBytes,
      logicDiffBytes,
      codeBytes: cc.length / 2,
    },
    demo: {
      address: DEMO,
      deployTx: DEMO_DEPLOY_TX,
      deployBlock: DEMO_BLOCK,
      foundation: deployer.address,
      claimDelaySeconds: DEMO_DELAY,
      cooldownSeconds: DEMO_COOLDOWN,
      fundTx: fundTx.hash,
      unMaturedClaim: { proposeTx: p0.hash, cancelTx: c0.hash, executeAfterCancel_revert: exec0Revert, note: "pre-maturity cancel STILL allowed (community veto preserved)" },
      maturedClaim: { proposeTx: p1.hash, payout: payout.toString(), readyAt, cancelAfterMaturity_revert: grievanceRevert, executeTx: ex1.hash, executeBlock: ex1.blockNumber, note: "matured cancel BLOCKED (ClaimMatured); execute pays frozen payout to frozen delegator" },
    },
    residualRisk: "Cancel is intentionally kept PERMISSIONLESS during the pre-maturity window (headline safety property: a compromised Foundation key alone cannot pay itself because anyone can cancel during CLAIM_DELAY). Trade-off: a griefer can still cancel a legitimate claim DURING its window, forcing the Foundation to re-propose (cheap for Foundation, gas cost to griefer each time). V2 eliminates the PERMANENT block — a matured claim can no longer be cancelled, so any claim that clears one full window becomes and stays executable. Restricting cancel to Foundation/proposer would remove the community veto and was deliberately NOT done.",
    scopeNotes: [
      "Holds NATIVE AERE only. NOT a token.",
      "V1 (0xAd0109...91bC) stays on-chain (0 real usage, harmless). Do NOT use it — a matured payout is grief-cancellable there.",
    ],
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("SUMMARY canonical AereSlashingInsuranceV2:", CANON);
}

main().catch((e) => { console.error(e); process.exit(1); });
