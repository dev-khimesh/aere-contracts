// deploy-raas-v2.js
//
// Bug-fix redeploy of the AERE Rollup-as-a-Service stack.
//   AereRaaSFactoryV2      — deploys the fixed AereRollupSettlementV2 template.
//   AereRollupSettlementV2 — fixes F6 (last-block challenge grief), F7 (rejected
//                            epoch freezes finalisation), the isFinalised
//                            ancestor medium, and the settleRevenue stuck-residual low.
//
// V1 factory 0x8C1b0018ab8C4299a75621a4BdD3cF26971B26Cd has 0 rollups registered,
// so NO live per-rollup settlement instance exists. Redeploying the factory (so
// future rollups use the fixed template) is safe and correct — nothing to migrate.
//
// This script:
//   1. Deploys the CANONICAL AereRaaSFactoryV2 (prod params matching V1, SINK=AereSink,
//      FOUNDATION=Foundation multisig). This is THE product factory for the SDK.
//   2. Deploys a deployer-owned DEMO factory (registrationBond 0, SINK=a MockSinkSimple,
//      short windows) so the deployer can register rollups for free and drive the
//      full challenge/finalisation lifecycle on-chain.
//   3. Registers two demo rollups and DEMONSTRATES live:
//        F6 — a last-block challenge on a VALID root is defended in the grace; the
//             root survives + finalises; the griefer's bond is SLASHED to the sink.
//        F7 — a rejected epoch is re-proposed; finalisation resumes (was frozen in V1).
//   4. Proves the deployed instances are byte-identical to the compiled sources,
//      ignoring immutable slots (immutableReferences-masked runtime compare), so the
//      canonical factory provably deploys the same fixed settlement the demo exercised.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-raas-v2.js --network aere

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;

const OUT = path.join(__dirname, "..", "deployments", "raas-v2.json");

const WAERE      = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8";
const AERE_SINK  = "0x69581B86A48161b067Ff4E01544780625B231676";
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const V1_FACTORY = "0x8C1b0018ab8C4299a75621a4BdD3cF26971B26Cd";

const CANON_REG_BOND     = ethers.parseEther("1000"); // matches V1
const CANON_MIN_SINK_BPS = 1000;                      // 10% floor (matches V1)
const CANON_WINDOW       = 21600;                     // 6h (matches V1)
const CANON_GRACE        = 3600;                      // 1h sequencer defense grace (new)

// demo params (windows kept comfortably larger than live tx latency so a challenge
// reliably lands in-window before the window closes)
const DEMO_A_WINDOW = 45,  DEMO_A_GRACE = 600; // F6 rollup: grace >> block time
const DEMO_B_WINDOW = 25,  DEMO_B_GRACE = 12;  // F7 rollup: short grace for a quick expired path
const BOND = ethers.parseEther("1");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function revertOf(e) { return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message; }

const FQ_FACTORY = "contracts/raas/AereRaaSFactoryV2.sol:AereRaaSFactoryV2";
const FQ_SETTLE  = "contracts/raas/AereRollupSettlementV2.sol:AereRollupSettlementV2";

async function immInfo(fq) {
  const bi = await hre.artifacts.getBuildInfo(fq);
  const [src, name] = fq.split(":");
  const dep = bi.output.contracts[src][name].evm.deployedBytecode;
  const refs = dep.immutableReferences || {};
  const regions = [];
  for (const k of Object.keys(refs)) for (const r of refs[k]) regions.push([r.start, r.length]);
  return { regions, artifact: "0x" + dep.object };
}
function maskHex(hex, regions) {
  const b = Buffer.from(hex.slice(2), "hex");
  for (const [start, len] of regions) for (let i = 0; i < len; i++) b[start + i] = 0;
  return "0x" + b.toString("hex");
}
async function proveIdentity(fq, addr) {
  const { regions, artifact } = await immInfo(fq);
  const onchain = await ethers.provider.getCode(addr);
  const match = maskHex(onchain, regions) === maskHex(artifact, regions);
  return { match, onchainBytes: (onchain.length - 2) / 2, artifactBytes: (artifact.length - 2) / 2, immRegions: regions.length };
}
async function tsNow() { return Number((await ethers.provider.getBlock("latest")).timestamp); }
async function waitUntilTs(target, label) {
  for (let i = 0; i < 240; i++) {
    const t = await tsNow();
    if (t >= target) return t;
    await sleep(1000);
  }
  throw new Error("waitUntilTs timeout for " + label);
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString(), "deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const F = await ethers.getContractFactory("AereRaaSFactoryV2");
  const RS = await ethers.getContractFactory("AereRollupSettlementV2");

  // ───────────── 1. CANONICAL factory (prod params) ─────────────
  console.log("\n== CANONICAL AereRaaSFactoryV2 ==");
  const canon = await F.deploy(WAERE, AERE_SINK, FOUNDATION, CANON_REG_BOND, CANON_MIN_SINK_BPS, CANON_WINDOW, CANON_GRACE);
  await canon.waitForDeployment();
  const canonAddr = await canon.getAddress();
  const crc = await canon.deploymentTransaction().wait();
  console.log("deployed:", canonAddr, "tx", crc.hash, "block", crc.blockNumber, "status", crc.status);
  if (crc.status !== 1) throw new Error("canonical factory deploy failed");
  const canonRead = {
    BOND_TOKEN: await canon.BOND_TOKEN(),
    SINK: await canon.SINK(),
    FOUNDATION: await canon.FOUNDATION(),
    REGISTRATION_BOND: (await canon.REGISTRATION_BOND()).toString(),
    MIN_SINK_BPS: (await canon.MIN_SINK_BPS()).toString(),
    DEFAULT_CHALLENGE_WINDOW: (await canon.DEFAULT_CHALLENGE_WINDOW()).toString(),
    DEFAULT_DEFENSE_GRACE: (await canon.DEFAULT_DEFENSE_GRACE()).toString(),
    rollupCount: (await canon.rollupCount()).toString(),
  };
  console.log("read:", JSON.stringify(canonRead));
  if (canonRead.BOND_TOKEN.toLowerCase() !== WAERE.toLowerCase()) throw new Error("BOND_TOKEN mismatch");
  if (canonRead.SINK.toLowerCase() !== AERE_SINK.toLowerCase()) throw new Error("SINK mismatch");
  if (canonRead.FOUNDATION.toLowerCase() !== FOUNDATION.toLowerCase()) throw new Error("FOUNDATION mismatch");
  const canonFactoryId = await proveIdentity(FQ_FACTORY, canonAddr);
  console.log("factory identity vs artifact (masked):", JSON.stringify(canonFactoryId));
  if (!canonFactoryId.match) throw new Error("canonical factory bytecode != artifact");

  // ───────────── 2. demo helpers + demo factory ─────────────
  console.log("\n== DEMO harness (token + sink + deployer-owned factory) ==");
  const T = await ethers.getContractFactory("MockERC20Lending");
  const demoToken = await T.deploy("RSDEMO", "RSDEMO", 18);
  await demoToken.waitForDeployment();
  const demoTokenAddr = await demoToken.getAddress();
  await (await demoToken.mint(deployer.address, ethers.parseEther("1000000"))).wait();
  console.log("demo bond/debt token:", demoTokenAddr, "(throwaway harness ERC20, not a product token)");

  const Sink = await ethers.getContractFactory("MockSinkSimple");
  const demoSink = await Sink.deploy();
  await demoSink.waitForDeployment();
  const demoSinkAddr = await demoSink.getAddress();
  console.log("demo sink           :", demoSinkAddr);

  const demoFactory = await F.deploy(demoTokenAddr, demoSinkAddr, deployer.address, 0, CANON_MIN_SINK_BPS, DEMO_A_WINDOW, DEMO_A_GRACE);
  await demoFactory.waitForDeployment();
  const demoFactoryAddr = await demoFactory.getAddress();
  const dfrc = await demoFactory.deploymentTransaction().wait();
  console.log("demo factory        :", demoFactoryAddr, "tx", dfrc.hash);
  const demoFactoryId = await proveIdentity(FQ_FACTORY, demoFactoryAddr);
  console.log("demo factory identity vs artifact (masked):", JSON.stringify(demoFactoryId));
  // canonical and demo factory share identical runtime IGNORING immutables:
  const { regions: fReg } = await immInfo(FQ_FACTORY);
  const canonFactoryMasked = maskHex(await ethers.provider.getCode(canonAddr), fReg);
  const demoFactoryMasked  = maskHex(await ethers.provider.getCode(demoFactoryAddr), fReg);
  const factoriesLogicIdentical = canonFactoryMasked === demoFactoryMasked;
  console.log("canonical factory == demo factory (masked):", factoriesLogicIdentical);
  if (!factoriesLogicIdentical) throw new Error("canonical/demo factory logic differ");

  // ───────────── 3a. F6 demo — register rollup A, defend a last-block challenge ─────────────
  console.log("\n== F6 demo: last-block challenge defended, griefer slashed ==");
  const ridA = ethers.id("aere-raas-v2:demo-F6");
  await (await demoFactory.registerRollup(ridA, deployer.address, deployer.address, demoTokenAddr,
    1000, 8000, 1000, BOND, DEMO_A_WINDOW, DEMO_A_GRACE, "demo:F6")).wait();
  const settleAAddr = (await demoFactory.rollups(ridA)).settlement;
  const sA = RS.attach(settleAAddr);
  console.log("settlement A        :", settleAAddr);
  const settleId = await proveIdentity(FQ_SETTLE, settleAAddr);
  console.log("settlement identity vs AereRollupSettlementV2 artifact (masked):", JSON.stringify(settleId));
  if (!settleId.match) throw new Error("settlement bytecode != AereRollupSettlementV2 artifact");

  await (await demoToken.approve(settleAAddr, ethers.MaxUint256)).wait();
  const propA = await (await sA.proposeStateRoot(1, ethers.id("A-root1"), ethers.id("A-l2#1"))).wait();
  const pAtA = Number((await sA.roots(1)).proposedAt);
  console.log("propose(1) tx", propA.hash, "proposedAt", pAtA, "window ends", pAtA + DEMO_A_WINDOW);

  const chalBalBefore = await demoToken.balanceOf(deployer.address);
  const chA = await (await sA.challenge(1, BOND, ethers.id("A-grief"))).wait();
  const chTs = Number((await ethers.provider.getBlock(chA.blockNumber)).timestamp);
  console.log("challenge(1) tx", chA.hash, "at ts", chTs, "in-window:", chTs < pAtA + DEMO_A_WINDOW);
  if (chTs >= pAtA + DEMO_A_WINDOW) throw new Error("challenge landed out of window; increase DEMO_A_WINDOW");

  // wait until the window is CLOSED (block.timestamp >= proposedAt + window)
  await waitUntilTs(pAtA + DEMO_A_WINDOW + 1, "F6 window close");
  const defTsPre = await tsNow();
  console.log("defending after window close: now", defTsPre, ">= windowEnd", pAtA + DEMO_A_WINDOW);
  const resA = await (await sA.resolveChallenge(1, false)).wait(); // sequencer defends valid root
  const resTs = Number((await ethers.provider.getBlock(resA.blockNumber)).timestamp);
  console.log("resolveChallenge(1,false) tx", resA.hash, "at ts", resTs, "(> windowEnd, within grace)");

  const sAroot1 = await sA.roots(1);
  const slashLanded = await demoToken.balanceOf(demoSinkAddr);
  const chalBalAfter = await demoToken.balanceOf(deployer.address);
  const f6 = {
    rollupId: ridA, settlement: settleAAddr,
    proposedAt: pAtA, windowEnd: pAtA + DEMO_A_WINDOW, challengeTs: chTs, defenseTs: resTs,
    proposeTx: propA.hash, challengeTx: chA.hash, defendTx: resA.hash,
    rootSurvived: !sAroot1.resolvedRejected,
    isEpochSettled1: await sA.isEpochSettled(1),
    bondSlashedToSink: slashLanded.toString(),
    sinkLastFlush: (await demoSink.lastFlushAmount()).toString(),
    challengerNetBondLost: (chalBalBefore - chalBalAfter).toString(),
  };
  console.log("F6 result:", JSON.stringify(f6));
  if (sAroot1.resolvedRejected) throw new Error("F6: valid root was rejected (defense failed)");
  if (slashLanded < BOND) throw new Error("F6: griefer bond not slashed to sink");
  const advA = await (await sA.advanceFinalisation()).wait();
  f6.advanceFinalisationTx = advA.hash;
  f6.latestFinalisedEpoch = (await sA.latestFinalisedEpoch()).toString();
  f6.isFinalised1 = await sA.isFinalised(1);
  console.log("after advanceFinalisation: latestFinalisedEpoch", f6.latestFinalisedEpoch, "isFinalised(1)", f6.isFinalised1);
  if (!f6.isFinalised1) throw new Error("F6: defended root did not finalise");

  // ───────────── 3b. F7 demo — rejected epoch re-proposed, finalisation resumes ─────────────
  console.log("\n== F7 demo: rejected epoch re-proposed, finalisation resumes ==");
  const ridB = ethers.id("aere-raas-v2:demo-F7");
  await (await demoFactory.registerRollup(ridB, deployer.address, deployer.address, demoTokenAddr,
    1000, 8000, 1000, BOND, DEMO_B_WINDOW, DEMO_B_GRACE, "demo:F7")).wait();
  const settleBAddr = (await demoFactory.rollups(ridB)).settlement;
  const sB = RS.attach(settleBAddr);
  console.log("settlement B        :", settleBAddr);
  await (await demoToken.approve(settleBAddr, ethers.MaxUint256)).wait();

  const propB1 = await (await sB.proposeStateRoot(1, ethers.id("B-root1"), ethers.id("B-l2#1"))).wait();
  const pAtB1 = Number((await sB.roots(1)).proposedAt);
  const chB = await (await sB.challenge(1, BOND, ethers.id("B-grief"))).wait();
  console.log("propose(1) tx", propB1.hash, "challenge(1) tx", chB.hash, "proposedAt", pAtB1);
  // sequencer stays absent past window+grace -> expired path rejects epoch 1
  await waitUntilTs(pAtB1 + DEMO_B_WINDOW + DEMO_B_GRACE + 1, "F7 expiry");
  const expB = await (await sB.resolveChallengeExpired(1)).wait();
  console.log("resolveChallengeExpired(1) tx", expB.hash, "rejected:", (await sB.roots(1)).resolvedRejected);
  const advB0 = await (await sB.advanceFinalisation()).wait();
  const frozenAt = (await sB.latestFinalisedEpoch()).toString();
  console.log("advanceFinalisation ->", advB0.hash, "latestFinalisedEpoch (frozen):", frozenAt);
  if (frozenAt !== "0") throw new Error("F7 setup: expected finalisation frozen at 0");

  // heal: re-propose epoch 1 (replacement) + propose epoch 2
  const repB1 = await (await sB.proposeStateRoot(1, ethers.id("B-root1b"), ethers.id("B-l2#1b"))).wait();
  const reReject = (await sB.roots(1)).resolvedRejected;
  console.log("re-propose(1) tx", repB1.hash, "resolvedRejected now:", reReject);
  if (reReject) throw new Error("F7: re-propose did not clear rejection");
  const propB2 = await (await sB.proposeStateRoot(2, ethers.id("B-root2"), ethers.id("B-l2#2"))).wait();
  const pAtB1b = Number((await sB.roots(1)).proposedAt);
  const pAtB2 = Number((await sB.roots(2)).proposedAt);
  await waitUntilTs(Math.max(pAtB1b, pAtB2) + DEMO_B_WINDOW + 1, "F7 heal window");
  const advB1 = await (await sB.advanceFinalisation()).wait();
  const f7 = {
    rollupId: ridB, settlement: settleBAddr,
    proposeTx: propB1.hash, challengeTx: chB.hash, expireRejectTx: expB.hash,
    frozenLatestFinalisedEpoch: frozenAt,
    reProposeTx: repB1.hash, propose2Tx: propB2.hash, advanceTx: advB1.hash,
    latestFinalisedEpoch: (await sB.latestFinalisedEpoch()).toString(),
    isFinalised1: await sB.isFinalised(1),
    isFinalised2: await sB.isFinalised(2),
  };
  console.log("F7 result:", JSON.stringify(f7));
  if (f7.latestFinalisedEpoch !== "2" || !f7.isFinalised1 || !f7.isFinalised2) {
    throw new Error("F7: finalisation did not resume after re-proposal");
  }

  // ───────────── write manifest ─────────────
  const out = {
    network: "AERE mainnet", chainId: Number(net.chainId),
    deployer: deployer.address, deployedAt: new Date().toISOString(),
    replaces: { AereRaaSFactory_v1: V1_FACTORY, note: "V1 factory had 0 rollups; no live settlement instance existed. V1 stays on-chain, harmless." },
    canonical: {
      AereRaaSFactoryV2: canonAddr, deployTx: crc.hash, deployBlock: crc.blockNumber,
      read: canonRead, identityVsArtifactMasked: canonFactoryId,
      template: "AereRollupSettlementV2 (FQ " + FQ_SETTLE + ")",
      note: "Product factory. SINK=AereSink, FOUNDATION=Foundation multisig, prod params match V1 + new DEFAULT_DEFENSE_GRACE=3600s. Deploys the fixed AereRollupSettlementV2 per rollup.",
    },
    identity: {
      canonicalFactoryEqualsDemoFactoryMasked: factoriesLogicIdentical,
      settlementInstanceEqualsArtifactMasked: settleId,
      demoFactoryIdentity: demoFactoryId,
      method: "runtime bytecode compared after zeroing solc immutableReferences byte-ranges; proves identical logic across differing immutables",
    },
    demo: {
      factory: demoFactoryAddr, factoryTx: dfrc.hash,
      harnessToken: demoTokenAddr, harnessSink: demoSinkAddr,
      note: "Deployer-owned. registrationBond=0, SINK=MockSinkSimple, debtToken=throwaway harness ERC20. Used only to drive the fix demonstrations. NOT a product token.",
      F6, F7,
    },
    fixes: {
      F6: "last-block challenge grief: DEFENSE_GRACE lets the sequencer resolveChallenge after window-end; a defeated/false challenger's bond is SLASHED to AereSink (not refunded). resolveChallengeExpired only callable after the grace.",
      F7: "rejected-epoch finalisation freeze: proposeStateRoot may REPLACE a rejected epoch, healing the gap so advanceFinalisation resumes. One griefing challenge can no longer permanently freeze latestFinalisedEpoch.",
      isFinalisedAncestor: "isFinalised(epoch) is now ancestor-aware (epoch <= latestFinalisedEpoch, contiguous). A descendant of a rejected/unsettled epoch can never read as final. Local notion exposed as isEpochSettled().",
      settleRevenueResidual: "flushResidualToSink() re-pushes any FREE debt-token balance (stuck sink residual / failed slash) to the sink, never touching activeBondEscrow.",
    },
    residualRisk: [
      "Phase-1 trust model unchanged: the sequencer still resolves challenges via off-chain Foundation attestation (accepted true/false). A malicious sequencer can still dismiss an honest challenge on a fraudulent root — that is the documented Phase-1 assumption, to be replaced by an on-chain fraud proof in Phase 2. Slashed bonds route to AereSink (not the sequencer) so a sequencer gains nothing from dismissing challenges.",
      "F7 healing requires the sequencer to re-propose a rejected epoch; finalisation stays paused (not frozen) until it does. A griefer cannot force a PERMANENT freeze, but can force a temporary halt that the sequencer clears by re-proposing.",
      "isFinalised now requires advanceFinalisation() to have been called up to the epoch (permissionless bookkeeping). Bridges should call it (or check isEpochSettled + ancestor) before releasing funds. This is strictly safer than V1's local read.",
    ],
    scopeNotes: [
      "NO NEW PRODUCT TOKEN. The demo harness ERC20 (RSDEMO) is a throwaway test fixture, like prior fix-wave probes.",
      "AereRaaSFactory V1 (" + V1_FACTORY + ") stays on-chain (0 rollups, harmless). New rollups should register through AereRaaSFactoryV2.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("\nSUMMARY canonical AereRaaSFactoryV2:", canonAddr);
  console.log("balance left:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
}

main().catch((e) => { console.error(e); process.exit(1); });
