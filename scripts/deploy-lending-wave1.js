// Deploy AereLendingOracle + Wave 1 AereLendingMarkets.
//
// Per-asset risk params per the masterplan (memory/saere_architecture):
//   Pair                    | LTV  | LiqThr | LiqBonus | Borrow fee bps | Cap (USDC.e)
//   BUIDL.e → USDC.e        | 90%  | 92%    | 1%       | 10             | 5M
//   USDY.e  → USDC.e        | 88%  | 91%    | 1%       | 10             | 5M
//   OUSG.e  → USDC.e        | 88%  | 91%    | 1%       | 10             | 5M
//   LBTC.e  → USDC.e        | 70%  | 78%    | 5%       | 30             | 3M
//   SolvBTC.e → USDC.e      | 65%  | 73%    | 6%       | 35             | 2M
//   pumpBTC.e → USDC.e      | 60%  | 70%    | 7%       | 40             | 1M
//
// Required env: AERE_SINK, USDC_E, BUIDL_E, USDY_E, OUSG_E, LBTC_E, SOLVBTC_E, PUMPBTC_E,
//               AGG_BUIDL, AGG_USDY, AGG_OUSG, AGG_LBTC, AGG_SOLVBTC, AGG_PUMPBTC, AGG_USDC

const { ethers } = require("hardhat");

const WAVE_1 = [
  { name: "BUIDL.e",   sym: "BUIDL_E",   ltv: 9000, liq: 9200, bonus: 100, fee: 10, cap: 5_000_000n, agg: "AGG_BUIDL",   col_dec: 18 },
  { name: "USDY.e",    sym: "USDY_E",    ltv: 8800, liq: 9100, bonus: 100, fee: 10, cap: 5_000_000n, agg: "AGG_USDY",    col_dec: 18 },
  { name: "OUSG.e",    sym: "OUSG_E",    ltv: 8800, liq: 9100, bonus: 100, fee: 10, cap: 5_000_000n, agg: "AGG_OUSG",    col_dec: 18 },
  { name: "LBTC.e",    sym: "LBTC_E",    ltv: 7000, liq: 7800, bonus: 500, fee: 30, cap: 3_000_000n, agg: "AGG_LBTC",    col_dec: 8 },
  { name: "SolvBTC.e", sym: "SOLVBTC_E", ltv: 6500, liq: 7300, bonus: 600, fee: 35, cap: 2_000_000n, agg: "AGG_SOLVBTC", col_dec: 18 },
  { name: "pumpBTC.e", sym: "PUMPBTC_E", ltv: 6000, liq: 7000, bonus: 700, fee: 40, cap: 1_000_000n, agg: "AGG_PUMPBTC", col_dec: 8 },
];

const STALENESS_RWA = 86_400;    // 24h for RWAs (NAV updates daily)
const STALENESS_BTC = 7_200;     // 2h for BTC LSTs
const DEVIATION_RWA = 200;        // 2% per-tick cap
const DEVIATION_BTC = 1000;       // 10% per-tick cap

async function main() {
  const need = ["AERE_SINK", "USDC_E", "AGG_USDC"];
  for (const k of need) if (!process.env[k]) throw new Error(`${k} env required`);

  const [deployer] = await ethers.getSigners();
  console.log("deployer:", deployer.address);
  console.log("sink:    ", process.env.AERE_SINK);

  // 1. Oracle.
  const Oracle = await ethers.getContractFactory("AereLendingOracle");
  const oracle = await Oracle.deploy();
  await oracle.waitForDeployment();
  console.log("AereLendingOracle:", await oracle.getAddress());

  // 2. Configure USDC.e debt feed.
  await (await oracle.configureFeed(
    process.env.USDC_E, 0, process.env.AGG_USDC, ethers.ZeroHash, STALENESS_RWA, 200, 8
  )).wait();
  console.log("  feed: USDC.e ->", process.env.AGG_USDC);

  // 3. Per-asset oracle config + market deployment.
  const Market = await ethers.getContractFactory("AereLendingMarket");
  const results = { oracle: await oracle.getAddress(), markets: {} };

  for (const p of WAVE_1) {
    const col = process.env[p.sym];
    const agg = process.env[p.agg];
    if (!col || !agg) { console.log(`  SKIP ${p.name} (env missing)`); continue; }

    const stale = p.fee >= 30 ? STALENESS_BTC : STALENESS_RWA;
    const dev   = p.fee >= 30 ? DEVIATION_BTC : DEVIATION_RWA;
    await (await oracle.configureFeed(col, 0, agg, ethers.ZeroHash, stale, dev, 8)).wait();

    const cfg = {
      collateral: col,
      debtToken: process.env.USDC_E,
      sink: process.env.AERE_SINK,
      oracle: await oracle.getAddress(),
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
    console.log(`  ${p.name} market: ${addr}`);
    results.markets[p.name] = addr;
  }

  console.log("\n--- aere-contracts.json fragment ---");
  console.log(JSON.stringify(results, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
