// demo-raas-v2.js
//
// Completes the on-chain F6/F7 demonstration for the ALREADY-DEPLOYED
// AereRaaSFactoryV2 stack (the canonical factory + demo harness were deployed by
// deploy-raas-v2.js; only the demo timing needed a more comfortable window than
// the first run's 12s). Reuses the deployed demo factory / harness token / sink,
// registers fresh demo rollups with robust windows, drives F6 + F7 live, and
// writes the final deployments/raas-v2.json manifest.
//
// Run (server): PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/demo-raas-v2.js --network aere

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;

const OUT = path.join(__dirname, "..", "deployments", "raas-v2.json");

const WAERE      = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8";
const AERE_SINK  = "0x69581B86A48161b067Ff4E01544780625B231676";
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const V1_FACTORY = "0x8C1b0018ab8C4299a75621a4BdD3cF26971B26Cd";

// already deployed by deploy-raas-v2.js
const CANON        = "0xB7F8c754AC3155197d76f01857172bBd5a5F39Ab";
const CANON_TX     = "0xf96939538ade8357866f3fb0d5db38f58076dc20bbd1c38b683eddfc221308ea";
const CANON_BLOCK  = 8909449;
const DEMO_FACTORY = "0x98dB536aDD17C281A41cb56a2fB580928e036e91";
const DEMO_TOKEN   = "0x447aD381321fE0F613dAF683C047974f26B040c0";
const DEMO_SINK    = "0x4D32d3D5cf6EFC92049326404bCe708F144404C4";

const F6_WINDOW = 45, F6_GRACE = 600; // comfortable window; grace >> block time
const F7_WINDOW = 25, F7_GRACE = 12;  // short grace for a quick expired path
const BOND = ethers.parseEther("1");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  return { match: maskHex(onchain, regions) === maskHex(artifact, regions), onchainBytes: (onchain.length - 2) / 2, artifactBytes: (artifact.length - 2) / 2, immRegions: regions.length };
}
async function tsNow() { return Number((await ethers.provider.getBlock("latest")).timestamp); }
async function waitUntilTs(target, label) {
  for (let i = 0; i < 300; i++) { if (await tsNow() >= target) return await tsNow(); await sleep(1000); }
  throw new Error("waitUntilTs timeout " + label);
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 2800n) throw new Error("wrong chain");
  console.log("deployer:", deployer.address, "balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  const F = await ethers.getContractFactory("AereRaaSFactoryV2");
  const RS = await ethers.getContractFactory("AereRollupSettlementV2");
  const T = await ethers.getContractFactory("MockERC20Lending");
  const Sink = await ethers.getContractFactory("MockSinkSimple");

  const canon = F.attach(CANON);
  const demoFactory = F.attach(DEMO_FACTORY);
  const demoToken = T.attach(DEMO_TOKEN);
  const demoSink = Sink.attach(DEMO_SINK);

  // canonical read + identity (for the manifest)
  const canonRead = {
    BOND_TOKEN: await canon.BOND_TOKEN(), SINK: await canon.SINK(), FOUNDATION: await canon.FOUNDATION(),
    REGISTRATION_BOND: (await canon.REGISTRATION_BOND()).toString(), MIN_SINK_BPS: (await canon.MIN_SINK_BPS()).toString(),
    DEFAULT_CHALLENGE_WINDOW: (await canon.DEFAULT_CHALLENGE_WINDOW()).toString(), DEFAULT_DEFENSE_GRACE: (await canon.DEFAULT_DEFENSE_GRACE()).toString(),
    rollupCount: (await canon.rollupCount()).toString(),
  };
  const canonFactoryId = await proveIdentity(FQ_FACTORY, CANON);
  const { regions: fReg } = await immInfo(FQ_FACTORY);
  const factoriesLogicIdentical = maskHex(await ethers.provider.getCode(CANON), fReg) === maskHex(await ethers.provider.getCode(DEMO_FACTORY), fReg);
  console.log("canonical read:", JSON.stringify(canonRead));
  console.log("canonical factory identity:", JSON.stringify(canonFactoryId), "| == demo factory (masked):", factoriesLogicIdentical);

  // ───────────── F6 demo ─────────────
  console.log("\n== F6 demo: last-block challenge defended, griefer slashed ==");
  const ridA = ethers.id("aere-raas-v2:demo-F6-" + Date.now());
  await (await demoFactory.registerRollup(ridA, deployer.address, deployer.address, DEMO_TOKEN, 1000, 8000, 1000, BOND, F6_WINDOW, F6_GRACE, "demo:F6")).wait();
  const settleAAddr = (await demoFactory.rollups(ridA)).settlement;
  const sA = RS.attach(settleAAddr);
  console.log("settlement A:", settleAAddr);
  const settleId = await proveIdentity(FQ_SETTLE, settleAAddr);
  console.log("settlement identity vs artifact (masked):", JSON.stringify(settleId));
  if (!settleId.match) throw new Error("settlement != artifact");

  await (await demoToken.approve(settleAAddr, ethers.MaxUint256)).wait();
  const propA = await (await sA.proposeStateRoot(1, ethers.id("A-root1"), ethers.id("A-l2#1"))).wait();
  const pAtA = Number((await sA.roots(1)).proposedAt);
  console.log("propose(1) tx", propA.hash, "proposedAt", pAtA, "windowEnd", pAtA + F6_WINDOW);
  const chalBalBefore = await demoToken.balanceOf(deployer.address);
  const sinkBalBefore = await demoToken.balanceOf(DEMO_SINK);
  const chA = await (await sA.challenge(1, BOND, ethers.id("A-grief"))).wait();
  const chTs = Number((await ethers.provider.getBlock(chA.blockNumber)).timestamp);
  console.log("challenge(1) tx", chA.hash, "at ts", chTs, "in-window:", chTs < pAtA + F6_WINDOW);
  if (chTs >= pAtA + F6_WINDOW) throw new Error("challenge out of window");

  await waitUntilTs(pAtA + F6_WINDOW + 2, "F6 window close");
  const beforeDefendTs = await tsNow();
  const resA = await (await sA.resolveChallenge(1, false)).wait(); // defend AFTER window close, within grace
  const resTs = Number((await ethers.provider.getBlock(resA.blockNumber)).timestamp);
  console.log("resolveChallenge(1,false) tx", resA.hash, "at ts", resTs, "> windowEnd", pAtA + F6_WINDOW, "=>", resTs > pAtA + F6_WINDOW);

  const sAroot1 = await sA.roots(1);
  const sinkDelta = (await demoToken.balanceOf(DEMO_SINK)) - sinkBalBefore;
  const chalDelta = chalBalBefore - (await demoToken.balanceOf(deployer.address));
  if (sAroot1.resolvedRejected) throw new Error("F6: valid root rejected");
  if (sinkDelta < BOND) throw new Error("F6: bond not slashed to sink");
  const advA = await (await sA.advanceFinalisation()).wait();
  const F6 = {
    rollupId: ridA, settlement: settleAAddr,
    proposedAt: pAtA, windowEnd: pAtA + F6_WINDOW, challengeTs: chTs, windowClosedBeforeDefense: beforeDefendTs >= pAtA + F6_WINDOW, defenseTs: resTs,
    proposeTx: propA.hash, challengeTx: chA.hash, defendTx: resA.hash, advanceTx: advA.hash,
    rootSurvived: !sAroot1.resolvedRejected, isEpochSettled1: await sA.isEpochSettled(1),
    bondSlashedToSinkDelta: sinkDelta.toString(), sinkLastFlush: (await demoSink.lastFlushAmount()).toString(),
    challengerNetBondLost: chalDelta.toString(),
    latestFinalisedEpoch: (await sA.latestFinalisedEpoch()).toString(), isFinalised1: await sA.isFinalised(1),
  };
  console.log("F6 result:", JSON.stringify(F6));
  if (!F6.isFinalised1) throw new Error("F6: defended root did not finalise");

  // ───────────── F7 demo ─────────────
  console.log("\n== F7 demo: rejected epoch re-proposed, finalisation resumes ==");
  const ridB = ethers.id("aere-raas-v2:demo-F7-" + Date.now());
  await (await demoFactory.registerRollup(ridB, deployer.address, deployer.address, DEMO_TOKEN, 1000, 8000, 1000, BOND, F7_WINDOW, F7_GRACE, "demo:F7")).wait();
  const settleBAddr = (await demoFactory.rollups(ridB)).settlement;
  const sB = RS.attach(settleBAddr);
  console.log("settlement B:", settleBAddr);
  await (await demoToken.approve(settleBAddr, ethers.MaxUint256)).wait();

  const propB1 = await (await sB.proposeStateRoot(1, ethers.id("B-root1"), ethers.id("B-l2#1"))).wait();
  const pAtB1 = Number((await sB.roots(1)).proposedAt);
  const chB = await (await sB.challenge(1, BOND, ethers.id("B-grief"))).wait();
  console.log("propose(1) tx", propB1.hash, "challenge(1) tx", chB.hash, "proposedAt", pAtB1);
  await waitUntilTs(pAtB1 + F7_WINDOW + F7_GRACE + 2, "F7 expiry");
  const expB = await (await sB.resolveChallengeExpired(1)).wait();
  const advB0 = await (await sB.advanceFinalisation()).wait();
  const frozenAt = (await sB.latestFinalisedEpoch()).toString();
  console.log("resolveChallengeExpired(1) tx", expB.hash, "rejected:", (await sB.roots(1)).resolvedRejected, "| frozen latestFinalisedEpoch:", frozenAt);
  if (frozenAt !== "0") throw new Error("F7 setup: expected frozen at 0");

  const repB1 = await (await sB.proposeStateRoot(1, ethers.id("B-root1b"), ethers.id("B-l2#1b"))).wait();
  if ((await sB.roots(1)).resolvedRejected) throw new Error("F7: re-propose did not clear rejection");
  const propB2 = await (await sB.proposeStateRoot(2, ethers.id("B-root2"), ethers.id("B-l2#2"))).wait();
  const pAtB1b = Number((await sB.roots(1)).proposedAt);
  const pAtB2 = Number((await sB.roots(2)).proposedAt);
  await waitUntilTs(Math.max(pAtB1b, pAtB2) + F7_WINDOW + 2, "F7 heal");
  const advB1 = await (await sB.advanceFinalisation()).wait();
  const F7 = {
    rollupId: ridB, settlement: settleBAddr,
    proposeTx: propB1.hash, challengeTx: chB.hash, expireRejectTx: expB.hash, frozenLatestFinalisedEpoch: frozenAt,
    reProposeTx: repB1.hash, propose2Tx: propB2.hash, advanceTx: advB1.hash,
    latestFinalisedEpoch: (await sB.latestFinalisedEpoch()).toString(), isFinalised1: await sB.isFinalised(1), isFinalised2: await sB.isFinalised(2),
  };
  console.log("F7 result:", JSON.stringify(F7));
  if (F7.latestFinalisedEpoch !== "2" || !F7.isFinalised1 || !F7.isFinalised2) throw new Error("F7: finalisation did not resume");

  // ───────────── manifest ─────────────
  const out = {
    network: "AERE mainnet", chainId: 2800, deployer: deployer.address, deployedAt: new Date().toISOString(),
    replaces: { AereRaaSFactory_v1: V1_FACTORY, note: "V1 factory had 0 rollups; no live settlement instance existed. V1 stays on-chain, harmless." },
    canonical: {
      AereRaaSFactoryV2: CANON, deployTx: CANON_TX, deployBlock: CANON_BLOCK, read: canonRead,
      identityVsArtifactMasked: canonFactoryId, template: "AereRollupSettlementV2 (" + FQ_SETTLE + ")",
      note: "Product factory. SINK=AereSink, FOUNDATION=Foundation multisig, prod params match V1 + DEFAULT_DEFENSE_GRACE=3600s. Deploys the fixed AereRollupSettlementV2 per rollup.",
    },
    identity: {
      canonicalFactoryEqualsDemoFactoryMasked: factoriesLogicIdentical,
      settlementInstanceEqualsArtifactMasked: settleId,
      method: "runtime bytecode compared after zeroing solc immutableReferences byte-ranges; proves identical logic across differing immutables",
    },
    demo: {
      factory: DEMO_FACTORY, harnessToken: DEMO_TOKEN, harnessSink: DEMO_SINK,
      note: "Deployer-owned. registrationBond=0, SINK=MockSinkSimple, debtToken=throwaway harness ERC20. Drives the fix demos only. NOT a product token.",
      F6, F7,
    },
    fixes: {
      F6: "last-block challenge grief: DEFENSE_GRACE lets the sequencer resolveChallenge after window-end; a defeated/false challenger's bond is SLASHED to AereSink (not refunded). resolveChallengeExpired only callable after the grace.",
      F7: "rejected-epoch finalisation freeze: proposeStateRoot may REPLACE a rejected epoch, healing the gap so advanceFinalisation resumes. One griefing challenge can no longer permanently freeze latestFinalisedEpoch.",
      isFinalisedAncestor: "isFinalised(epoch) is now ancestor-aware (epoch <= latestFinalisedEpoch, contiguous). A descendant of a rejected/unsettled epoch can never read as final. Local notion exposed as isEpochSettled().",
      settleRevenueResidual: "flushResidualToSink() re-pushes any FREE debt-token balance (stuck sink residual / failed slash) to the sink, never touching activeBondEscrow.",
    },
    residualRisk: [
      "Phase-1 trust model unchanged: the sequencer still resolves challenges (Phase-2 will add an on-chain fraud proof). Slashed bonds route to AereSink (not the sequencer), so a sequencer gains nothing from dismissing an honest challenge.",
      "F7 healing needs the sequencer to re-propose a rejected epoch; finalisation stays PAUSED (not frozen) until it does. A griefer cannot force a PERMANENT freeze.",
      "isFinalised now needs advanceFinalisation() called up to the epoch (permissionless). Strictly safer than V1's local read; bridges should call it (or check isEpochSettled + ancestor) before releasing funds.",
    ],
    scopeNotes: [
      "NO NEW PRODUCT TOKEN. The demo harness ERC20 (RSDEMO) is a throwaway test fixture.",
      "AereRaaSFactory V1 (" + V1_FACTORY + ") stays on-chain (0 rollups, harmless). New rollups register through AereRaaSFactoryV2.",
      "First deploy run left an unused demo settlement (window=12s) at demo factory rollup#1; ignore it. The F6/F7 demos above use the freshly-registered robust-window rollups.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("SUMMARY canonical AereRaaSFactoryV2:", CANON);
  console.log("balance left:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
}

main().catch((e) => { console.error(e); process.exit(1); });
