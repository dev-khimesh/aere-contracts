// deploy-audit-pass-stack.js
//
// MASTER DEPLOY ORCHESTRATOR for the post-audit contract stack on AERE Chain 2800.
//
// Deploys (in dependency order):
//   1. AereProof v0       — AereSanctionsRegistry + ChainalysisOracleWrapper
//                            + AereTravelRuleHashRegistry + AereForensicEventRegistry
//   2. Agentic            — AereAgent (with pre-computed AERE402Facilitator addr)
//                            + AERE402Facilitator (wired back to AereAgent)
//   3. Wave 1 Lending     — AereLendingOracle + 6 isolated AereLendingMarkets
//   4. RaaS               — AereRaaSFactory (RollupSettlement spawned per-rollup later)
//
// Reads existing addresses (sink, USDC.e, WAERE, NavOracle) from
// `deployments/*.json` artifacts. NEVER re-deploys an existing immutable
// contract.
//
// Idempotent: skips a phase if its output file already exists, unless
// FORCE=1 env override.
//
// All deployments are EOA-signed by `process.env.PRIVATE_KEY` deployer.
// The Foundation (Ledger) 2-of-3 multisig is only needed AFTER deploy for:
//   - configuring oracle feeds (owner: Foundation)
//   - configuring RaaSFactory parameters (none — immutable at deploy)
//   - registering bots / committing first sanctions root on AereProof
//
// Outputs:
//   - deployments/audit-pass-stack-2026-06-07.json
//   - deployments/audit-pass-stack-LEDGER-CHECKLIST.json
//
// Run:
//   AERE_SINK=0x.. USDC_E=0x.. AERE_FOUNDATION=0x.. NAV_ORACLE=0x.. \
//     AGG_BUIDL=0x.. AGG_USDY=0x.. AGG_OUSG=0x.. AGG_USDC=0x.. \
//     BUIDL_E=0x.. USDY_E=0x.. OUSG_E=0x.. \
//     npx hardhat run scripts/deploy-audit-pass-stack.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const DEPLOYMENTS_DIR = path.join(__dirname, "..", "deployments");
const OUT_PATH = path.join(DEPLOYMENTS_DIR, "audit-pass-stack-2026-06-07.json");
const LEDGER_PATH = path.join(DEPLOYMENTS_DIR, "audit-pass-stack-LEDGER-CHECKLIST.json");

const requireEnv = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} env required`);
  if (!ethers.isAddress(v)) throw new Error(`${k} not a valid address: ${v}`);
  return v;
};

function loadExisting() {
  if (fs.existsSync(OUT_PATH) && process.env.FORCE !== "1") {
    return JSON.parse(fs.readFileSync(OUT_PATH, "utf8"));
  }
  return null;
}

async function deployIfMissing(state, key, factoryName, args, prePhase) {
  if (state[key]) {
    console.log(`  [skip] ${key} already at ${state[key]}`);
    return state[key];
  }
  if (prePhase) await prePhase();
  const Factory = await ethers.getContractFactory(factoryName);
  const c = await Factory.deploy(...args);
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log(`  [new ] ${key.padEnd(36)} ${addr}`);
  state[key] = addr;
  fs.writeFileSync(OUT_PATH, JSON.stringify(state, null, 2));
  return addr;
}

// Auto-deploys a Foundation aggregator per collateral if AGG_<ASSET> env is
// missing. Sane defaults locked to risk tier (RWA = monthly NAV path).
async function ensureFoundationAggregator(envKey, label, initialPriceUsd8dec, jumpBps, heartbeatSec) {
  if (process.env[envKey]) return process.env[envKey];
  console.log(`  ${envKey} missing → deploying AereFoundationAggregator for ${label}`);
  const Agg = await ethers.getContractFactory("AereFoundationAggregator");
  const agg = await Agg.deploy(label, jumpBps, heartbeatSec, initialPriceUsd8dec);
  await agg.waitForDeployment();
  const addr = await agg.getAddress();
  console.log(`    AereFoundationAggregator(${label}): ${addr}`);
  return addr;
}

// Wave 1 risk params (locked from immediate_build_plan).
const WAVE_1 = [
  { name: "BUIDL.e",   sym: "BUIDL_E",   ltv: 9000, liq: 9200, bonus: 100, fee: 10, cap: 5_000_000n, agg: "AGG_BUIDL",   col_dec: 18 },
  { name: "USDY.e",    sym: "USDY_E",    ltv: 8800, liq: 9100, bonus: 100, fee: 10, cap: 5_000_000n, agg: "AGG_USDY",    col_dec: 18 },
  { name: "OUSG.e",    sym: "OUSG_E",    ltv: 8800, liq: 9100, bonus: 100, fee: 10, cap: 5_000_000n, agg: "AGG_OUSG",    col_dec: 18 },
  { name: "LBTC.e",    sym: "LBTC_E",    ltv: 7000, liq: 7800, bonus: 500, fee: 30, cap: 3_000_000n, agg: "AGG_LBTC",    col_dec: 8 },
  { name: "SolvBTC.e", sym: "SOLVBTC_E", ltv: 6500, liq: 7300, bonus: 600, fee: 35, cap: 2_000_000n, agg: "AGG_SOLVBTC", col_dec: 18 },
  { name: "pumpBTC.e", sym: "PUMPBTC_E", ltv: 6000, liq: 7000, bonus: 700, fee: 40, cap: 1_000_000n, agg: "AGG_PUMPBTC", col_dec: 8 },
];

async function main() {
  const SINK        = requireEnv("AERE_SINK");
  const USDC_E      = requireEnv("USDC_E");
  const FOUNDATION  = requireEnv("AERE_FOUNDATION");
  const NAV_ORACLE  = requireEnv("NAV_ORACLE");
  const AGG_USDC    = requireEnv("AGG_USDC");

  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  console.log(`Network: chainId=${network.chainId}`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Sink: ${SINK}`);
  console.log(`Foundation (Ledger): ${FOUNDATION}`);

  let state = loadExisting() || {
    chainId: Number(network.chainId),
    deployer: deployer.address,
    foundation: FOUNDATION,
    sink: SINK,
    deployedAt: new Date().toISOString(),
    AereProof: {},
    Agentic: {},
    Lending: { markets: {} },
    RaaS: {},
  };

  /* ====================== Phase 1: AereProof v0 ======================== */
  console.log("\n=== Phase 1: AereProof v0 (compliance primitives) ===");

  state.AereProof.AereSanctionsRegistry = await deployIfMissing(
    state.AereProof, "AereSanctionsRegistry", "AereSanctionsRegistry", []
  );
  state.AereProof.ChainalysisOracleWrapper = await deployIfMissing(
    state.AereProof, "ChainalysisOracleWrapper", "ChainalysisOracleWrapper", []
  );
  state.AereProof.AereTravelRuleHashRegistry = await deployIfMissing(
    state.AereProof, "AereTravelRuleHashRegistry", "AereTravelRuleHashRegistry", []
  );
  state.AereProof.AereForensicEventRegistry = await deployIfMissing(
    state.AereProof, "AereForensicEventRegistry", "AereForensicEventRegistry", []
  );

  /* ====================== Phase 2: Agentic stack ======================= */
  console.log("\n=== Phase 2: Agentic (AereAgent + AERE402Facilitator) ===");

  if (!state.Agentic.AereAgent || !state.Agentic.AERE402Facilitator) {
    // Pre-compute facilitator address.
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const futureFacilitator = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
    console.log(`  predicted AERE402Facilitator: ${futureFacilitator}`);

    const Agent = await ethers.getContractFactory("AereAgent");
    const agent = await Agent.deploy(futureFacilitator);
    await agent.waitForDeployment();
    const agentAddr = await agent.getAddress();
    console.log(`  [new ] AereAgent                           ${agentAddr}`);
    state.Agentic.AereAgent = agentAddr;

    const Fac = await ethers.getContractFactory("AERE402Facilitator");
    const fac = await Fac.deploy(agentAddr, SINK);
    await fac.waitForDeployment();
    const facAddr = await fac.getAddress();
    if (facAddr.toLowerCase() !== futureFacilitator.toLowerCase()) {
      throw new Error(`CREATE address mismatch: predicted ${futureFacilitator} got ${facAddr}`);
    }
    console.log(`  [new ] AERE402Facilitator                  ${facAddr}`);
    state.Agentic.AERE402Facilitator = facAddr;
    fs.writeFileSync(OUT_PATH, JSON.stringify(state, null, 2));
  } else {
    console.log(`  [skip] AereAgent at ${state.Agentic.AereAgent}`);
    console.log(`  [skip] AERE402Facilitator at ${state.Agentic.AERE402Facilitator}`);
  }

  /* ====================== Phase 3: Wave 1 Lending ====================== */
  console.log("\n=== Phase 3: Wave 1 Lending (oracle + 6 markets) ===");

  state.Lending.AereLendingOracle = await deployIfMissing(
    state.Lending, "AereLendingOracle", "AereLendingOracle", []
  );
  const oracleAddr = state.Lending.AereLendingOracle;
  const oracle = await ethers.getContractAt("AereLendingOracle", oracleAddr);

  // Configure USDC.e feed (idempotent: configureFeed overwrites).
  const usdcFeed = await oracle.feeds(USDC_E);
  if (!usdcFeed.configured) {
    // USDC.e — auto-deploy a Foundation aggregator at $1 if no canonical feed env.
    const aggUsdc = process.env.AGG_USDC || await ensureFoundationAggregator(
      "AGG_USDC", "USDC.e/USD", 1_00000000n, 100, 86400
    );
    console.log(`  configureFeed(USDC.e, ChainlinkLike, ${aggUsdc})`);
    await (await oracle.configureFeed(USDC_E, 0, aggUsdc, ethers.ZeroHash, 86400, 200, 8)).wait();
    state.Lending.AGG_USDC = aggUsdc;
  }

  // Per-asset markets.
  const Market = await ethers.getContractFactory("AereLendingMarket");
  for (const p of WAVE_1) {
    if (state.Lending.markets[p.name]) {
      console.log(`  [skip] ${p.name.padEnd(12)} market at ${state.Lending.markets[p.name].market}`);
      continue;
    }
    const col = process.env[p.sym];
    if (!col) {
      console.log(`  [skip] ${p.name.padEnd(12)} env missing (${p.sym}) — Warp Route not yet deployed`);
      continue;
    }
    // Aggregator: auto-deploy a Foundation aggregator if not provided.
    // RWAs default to $1 + monthly heartbeat; BTC LSTs default to $65k + hourly.
    const isBtc = p.fee >= 30;
    const defaultPrice = isBtc ? 65_000_00000000n : 1_00000000n;
    const defaultJump  = isBtc ? 1000 : 200;     // 10% BTC vol / 2% RWA per-update cap
    const defaultBeat  = isBtc ? 3600 : 86400;   // 1h BTC / 24h RWA
    const agg = await ensureFoundationAggregator(p.agg, `${p.name}/USD`, defaultPrice, defaultJump, defaultBeat);
    // Oracle feed.
    const colFeed = await oracle.feeds(col);
    if (!colFeed.configured) {
      const stale = p.fee >= 30 ? 7_200 : 86_400;
      const dev   = p.fee >= 30 ? 1000  : 200;
      console.log(`  configureFeed(${p.name}, ChainlinkLike, ${agg})`);
      await (await oracle.configureFeed(col, 0, agg, ethers.ZeroHash, stale, dev, 8)).wait();
    }
    const cfg = {
      collateral: col,
      debtToken: USDC_E,
      sink: SINK,
      oracle: oracleAddr,
      ltvBps: p.ltv,
      liqThresholdBps: p.liq,
      liqBonusBps: p.bonus,
      borrowFeeBps: p.fee,
      marketDebtCap: p.cap * 10n ** 6n,
      collateralDecimals: p.col_dec,
      debtDecimals: 6,
    };
    const m = await Market.deploy(cfg);
    await m.waitForDeployment();
    const addr = await m.getAddress();
    console.log(`  [new ] ${p.name.padEnd(12)} market         ${addr}`);
    state.Lending.markets[p.name] = { market: addr, collateral: col, aggregator: agg, ...p, cap: undefined };
    fs.writeFileSync(OUT_PATH, JSON.stringify(state, null, 2));
  }

  /* ========================= Phase 4: RaaS ============================= */
  console.log("\n=== Phase 4: RaaS Factory ===");

  // BOND_TOKEN = WAERE (already deployed). registrationBond = 1000 WAERE.
  const WAERE = JSON.parse(fs.readFileSync(path.join(DEPLOYMENTS_DIR, "critical-relaunch.json"))).WAERE;
  state.RaaS.AereRaaSFactory = await deployIfMissing(
    state.RaaS, "AereRaaSFactory", "AereRaaSFactory",
    [
      WAERE,                       // BOND_TOKEN
      SINK,                        // SINK
      FOUNDATION,                  // FOUNDATION (signs Phase 1 exits)
      1000n * 10n ** 18n,          // REGISTRATION_BOND = 1000 WAERE
      1000,                        // MIN_SINK_BPS = 10% floor
      6 * 3600,                    // DEFAULT_CHALLENGE_WINDOW = 6h
    ]
  );

  /* ==================== Phase 5: Ownership transfer ==================== */
  console.log("\n=== Phase 5: Ownership transfers (deployer → Foundation) ===");
  console.log("  Contracts with Ownable transferred to Foundation multisig:");
  console.log("  - AereSanctionsRegistry");
  console.log("  - ChainalysisOracleWrapper");
  console.log("  - AereTravelRuleHashRegistry");
  console.log("  - AereForensicEventRegistry");
  console.log("  - AereLendingOracle");
  console.log("  - AereLendingMarket x 6 (per-pair owner)");
  console.log("  These are NOT transferred automatically — Foundation Ledger must call");
  console.log("  transferOwnership(FOUNDATION) for each. Calldata printed below.");

  /* ====================== Build Ledger checklist ======================= */
  const ledger = buildLedgerChecklist(state, FOUNDATION);
  fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2));
  console.log(`\nLedger calldata checklist written to ${LEDGER_PATH}`);

  console.log("\n=== Summary ===");
  console.log(JSON.stringify(state, null, 2));
}

function buildLedgerChecklist(state, foundation) {
  const txs = [];
  const TRANSFER_SIG = "0xf2fde38b"; // transferOwnership(address)
  const padAddr = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const transferData = TRANSFER_SIG + padAddr(foundation);

  const ownableContracts = [
    ["AereProof.AereSanctionsRegistry",     state.AereProof.AereSanctionsRegistry],
    ["AereProof.ChainalysisOracleWrapper",  state.AereProof.ChainalysisOracleWrapper],
    ["AereProof.AereTravelRuleHashRegistry",state.AereProof.AereTravelRuleHashRegistry],
    ["AereProof.AereForensicEventRegistry", state.AereProof.AereForensicEventRegistry],
    ["Lending.AereLendingOracle",           state.Lending.AereLendingOracle],
  ];
  for (const [name, addr] of ownableContracts) {
    if (!addr) continue;
    txs.push({
      step: name,
      to: addr,
      data: transferData,
      value: "0",
      description: `transferOwnership(${foundation}) on ${name}`,
      signer: "Foundation Ledger (deployer EOA must hold ownership at the time of this tx)",
    });
  }
  for (const [name, m] of Object.entries(state.Lending.markets || {})) {
    txs.push({
      step: `Lending.${name}.market`,
      to: m.market,
      data: transferData,
      value: "0",
      description: `transferOwnership(${foundation}) on AereLendingMarket(${name})`,
      signer: "deployer EOA holds ownership → signs transfer; thereafter Foundation Ledger",
    });
  }
  return {
    chainId: state.chainId,
    target: foundation,
    note: "Sign each tx in order. After completion the Foundation Ledger 2-of-3 multisig is the sole owner of all listed contracts.",
    transactions: txs,
  };
}

main().catch((e) => { console.error(e); process.exit(1); });
