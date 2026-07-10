// Wire existing fee-source contracts to flush into AereSink.
//
// This script DOES NOT submit any transactions itself. It prints the
// Foundation Ledger calldata required to switch each fee source from
// V1 routing (direct burn) to V1.1 routing (sink-aware). The Foundation
// 2-of-3 multisig then submits these with Ledger signatures.
//
// Fee sources covered:
//   - AereCoinbaseSplitter v1.1  (already covered by deploy-splitter-v2-and-wire.js)
//   - AereFeeMonetization        (Tier-1.10 — 20% dev-fee router on registered contracts)
//   - AereSettlementHub          (Q3 2026 — institutional settlement venue)
//   - AereSwap V2 LP fee residual (small bucket; setSink on the swap router)
//
// Inputs:
//   - aerenew/contracts/deployments/saere-sink/chain-2800-deploy.json  (AereSink address)
//   - aerenew/contracts/deployments/critical-relaunch.json             (existing live contracts)
//
// Output: JSON manifest with one entry per fee-source contract describing
//   - target address (`to`)
//   - calldata (`data`)
//   - human-readable description
//   - status (READY / PENDING — pending if the destination contract doesn't
//     yet expose a setSink function — flagged for future audit-paid upgrade)
//
// Run:
//   npx hardhat run scripts/sink/wire-fee-sources.js --network aereMainnet

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

async function main() {
  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 2800n) {
    throw new Error("Wrong chain — expected 2800 (AERE mainnet).");
  }

  const sinkRecord = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "..", "deployments", "saere-sink", `chain-${net.chainId}-deploy.json`),
      "utf8"
    )
  );
  const splitterV2Record = (() => {
    const p = path.join(__dirname, "..", "..", "deployments", "splitter-v2", `chain-${net.chainId}-deploy.json`);
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
  })();
  const liveDeploys = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "..", "deployments", "critical-relaunch.json"),
      "utf8"
    )
  );

  const SINK = sinkRecord.addresses.AereSink;

  // Helper: 4-byte selector for setSink(address)
  const setSinkIface = new ethers.Interface(["function setSink(address)"]);

  const actions = [];

  /* --------------------- AereCoinbaseSplitter (V1 retire) --------------------- */

  // V1's lifecycle:
  //   1. SplitterV2 deployed and ownership transferred to Foundation.
  //   2. Foundation proposeSink on V2 + waits 7 days + accepts.
  //   3. Validator forwarders switch from V1 to V2 (off-chain config).
  //   4. Foundation calls setBurnBps(0) on V1 to make it a no-op.
  // SplitterV2 is the canonical sink path post-migration.
  actions.push({
    name: "AereCoinbaseSplitterV2 (deployed separately)",
    to: splitterV2Record?.addresses.AereCoinbaseSplitterV2 ?? null,
    data: null,
    description: "See deployments/splitter-v2/ for the full V2 wire — the sink is " +
                 "proposed via proposeSink(AereSink) + 7-day timelock + acceptSink.",
    status: splitterV2Record ? "READY" : "PENDING — run deploy-splitter-v2-and-wire.js first",
  });

  if (splitterV2Record) {
    const proposeIface = new ethers.Interface(["function proposeSink(address)"]);
    const acceptIface  = new ethers.Interface(["function acceptSink()"]);
    actions.push({
      name: "AereCoinbaseSplitterV2.proposeSink",
      to: splitterV2Record.addresses.AereCoinbaseSplitterV2,
      data: proposeIface.encodeFunctionData("proposeSink", [SINK]),
      description: `Set pending sink to ${SINK}. 7-day timelock begins.`,
      status: "READY — Foundation Ledger sign",
    });
    actions.push({
      name: "AereCoinbaseSplitterV2.acceptSink  (after 7 days)",
      to: splitterV2Record.addresses.AereCoinbaseSplitterV2,
      data: acceptIface.encodeFunctionData("acceptSink"),
      description: "Accept the pending sink. From here, 15% of all validator coinbase flows through AereSink.",
      status: "READY — submit after 7 days have elapsed",
    });
  }

  /* --------------------- AereFeeMonetization --------------------- */

  const feeMonetizationAddr =
    liveDeploys.AereFeeMonetization ||
    liveDeploys.contracts?.AereFeeMonetization ||
    null;

  if (feeMonetizationAddr) {
    // AereFeeMonetization sends 5% of every dApp gas fee to Foundation treasury
    // by default. We rewire that 5% to AereSink. This requires the
    // monetization contract to expose setProtocolReceiver(address). The
    // currently-deployed version uses setFoundation(address). If a setSink
    // function isn't present, we instead retarget the existing Foundation
    // bucket to the sink address — the receiving sink contract treats incoming
    // AERE the same way as any other input.
    const ifaceCandidate = new ethers.Interface([
      "function setFoundation(address)",
      "function setProtocolReceiver(address)",
    ]);
    actions.push({
      name: "AereFeeMonetization.setFoundation(AereSink) — repurpose Foundation bucket",
      to: feeMonetizationAddr,
      data: ifaceCandidate.encodeFunctionData("setFoundation", [SINK]),
      description: "Repoints the 5% protocol bucket directly at AereSink. The " +
                   "Foundation bucket then flows through the immutable 15/40/45 " +
                   "split: BURN/BUYBACK/STAKER. No need for a new monetization " +
                   "deployment.",
      status: "READY — Foundation Ledger sign",
      note: "If the deployed AereFeeMonetization rejects this signature, deploy " +
            "AereFeeMonetizationV2 with native setSink support and migrate by " +
            "iterating registered contract owners.",
    });
  } else {
    actions.push({
      name: "AereFeeMonetization",
      to: null,
      data: null,
      description: "AereFeeMonetization address not in deployments/critical-relaunch.json — wire skipped.",
      status: "MANUAL — populate address and re-run",
    });
  }

  /* --------------------- AereSettlementHub --------------------- */

  actions.push({
    name: "AereSettlementHub.setSink",
    to: null,
    data: null,
    description: "AereSettlementHub ships Q3 2026 with native sink wiring in the " +
                 "constructor. No retroactive setSink needed; this entry is here " +
                 "as a roadmap reminder.",
    status: "PENDING — Q3 2026 deploy",
  });

  /* --------------------- AereSwap V2 router LP fee residual --------------------- */

  // The V2 router takes 0.3% LP fee, 0.25% to LPs and 0.05% to protocol. The
  // protocol bucket points at Foundation today. We retarget it to AereSink so
  // the LP fee residual also feeds the flywheel.
  const aereSwapV2Router = liveDeploys.AereSwapV2Router || liveDeploys.contracts?.AereSwapV2Router || null;
  if (aereSwapV2Router) {
    const swapIface = new ethers.Interface(["function setProtocolReceiver(address)"]);
    actions.push({
      name: "AereSwapV2Router.setProtocolReceiver(AereSink)",
      to: aereSwapV2Router,
      data: swapIface.encodeFunctionData("setProtocolReceiver", [SINK]),
      description: "0.05% LP fee residual flows to AereSink instead of Foundation treasury.",
      status: "READY — Foundation Ledger sign",
    });
  } else {
    actions.push({
      name: "AereSwapV2Router.setProtocolReceiver",
      to: null,
      data: null,
      description: "AereSwapV2Router address not in deployments — wire skipped.",
      status: "MANUAL — populate address and re-run",
    });
  }

  /* --------------------- Output --------------------- */

  console.log("======================================================================");
  console.log("AERE — wire-fee-sources manifest");
  console.log("======================================================================");
  console.log("Sink:", SINK);
  console.log("");
  for (const a of actions) {
    console.log(`* ${a.name}`);
    console.log(`  status: ${a.status}`);
    if (a.to) console.log(`  to:     ${a.to}`);
    if (a.data) console.log(`  data:   ${a.data}`);
    console.log(`  why:    ${a.description}`);
    if (a.note) console.log(`  note:   ${a.note}`);
    console.log("");
  }

  const out = {
    chainId: 2800,
    sink: SINK,
    generatedAt: Math.floor(Date.now() / 1000),
    actions,
  };

  const outDir = path.join(__dirname, "..", "..", "deployments", "wire-fee-sources");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `chain-${net.chainId}-wire.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`Manifest: ${outPath}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
