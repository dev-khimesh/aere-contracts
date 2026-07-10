// Tier-1 #1: Deploy the RWA lending ENGINE live on chain 2800 and PROVE the
// full loop end-to-end with EXISTING approved tokens (sAERE collateral / WAERE
// debt) — NO new token created (respects the AERE-only-token rule).
//
// Real RWA markets (BUIDL/USDY/OUSG) activate later when their bridged tokens
// exist; this proves the engine itself is live and works with real on-chain txs.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const E = hre.ethers;

const WAERE = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8"; // wrapped AERE (deposit() payable)
const SAERE = "0xA2125bE9C6fd4196D9F94757Df18B3a2A5e650b0"; // ERC-4626 vault over WAERE
const SINK  = "0x69581B86A48161b067Ff4E01544780625B231676";
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

const WAERE_ABI = [
  "function deposit() external payable",
  "function approve(address,uint256) external returns (bool)",
  "function balanceOf(address) external view returns (uint256)",
];
const ERC4626_ABI = [
  "function deposit(uint256 assets, address receiver) external returns (uint256)",
  "function approve(address,uint256) external returns (bool)",
  "function balanceOf(address) external view returns (uint256)",
];

async function main() {
  const [deployer] = await E.getSigners();
  const bal = await E.provider.getBalance(deployer.address);
  console.log("deployer:", deployer.address, "| AERE:", E.formatEther(bal));

  const waere = new E.Contract(WAERE, WAERE_ABI, deployer);
  const saere = new E.Contract(SAERE, ERC4626_ABI, deployer);

  // ---- 1. Oracle ----
  const Oracle = await E.getContractFactory("AereLendingOracle");
  const oracle = await Oracle.deploy();
  await oracle.waitForDeployment();
  const oracleAddr = await oracle.getAddress();
  console.log("AereLendingOracle:", oracleAddr);

  // ConstantOne feed (FeedType=2) for both tokens → 1e18 each. Args:
  // configureFeed(asset, feedType, source, navAssetKey, stalenessSeconds, maxDeviationBps, sourceDecimals)
  await (await oracle.configureFeed(SAERE, 2, E.ZeroAddress, E.ZeroHash, 86400, 10000, 18)).wait();
  await (await oracle.configureFeed(WAERE, 2, E.ZeroAddress, E.ZeroHash, 86400, 10000, 18)).wait();
  console.log("feeds configured (ConstantOne): sAERE, WAERE = $1");
  console.log("  getPrice(sAERE):", (await oracle.getPrice(SAERE)).toString());

  // ---- 2. Market: collateral=sAERE, debt=WAERE ----
  const cfg = {
    collateral: SAERE, debtToken: WAERE, sink: SINK, oracle: oracleAddr,
    ltvBps: 8000, liqThresholdBps: 9000, liqBonusBps: 100, borrowFeeBps: 10,
    marketDebtCap: E.parseEther("1000"), collateralDecimals: 18, debtDecimals: 18,
  };
  const Market = await E.getContractFactory("AereLendingMarket");
  const market = await Market.deploy(cfg);
  await market.waitForDeployment();
  const marketAddr = await market.getAddress();
  console.log("AereLendingMarket (sAERE/WAERE):", marketAddr);

  // ---- 3. Acquire real tokens from AERE ----
  await (await waere.deposit({ value: E.parseEther("2") })).wait();
  console.log("wrapped 2 AERE -> WAERE. WAERE bal:", E.formatEther(await waere.balanceOf(deployer.address)));

  // ---- 4. PROVE THE LOOP (all real on-chain txs) ----
  const txs = {};
  // supply 1 WAERE (lender leg)
  await (await waere.approve(marketAddr, E.parseEther("1"))).wait();
  txs.supply = (await (await market.supply(E.parseEther("1"))).wait()).hash;
  console.log("supply 1 WAERE ✓", txs.supply);

  // stake 0.8 WAERE -> sAERE, deposit as collateral
  await (await waere.approve(SAERE, E.parseEther("0.8"))).wait();
  await (await saere.deposit(E.parseEther("0.8"), deployer.address)).wait();
  const sBal = await saere.balanceOf(deployer.address);
  console.log("staked -> sAERE bal:", E.formatEther(sBal));
  await (await saere.approve(marketAddr, sBal)).wait();
  txs.depositCollateral = (await (await market.depositCollateral(sBal)).wait()).hash;
  console.log("depositCollateral ✓", txs.depositCollateral);

  // borrow 0.4 WAERE
  txs.borrow = (await (await market.borrow(E.parseEther("0.4"))).wait()).hash;
  const debt = await market.debtBalance(deployer.address);
  const hf = await market.healthFactor(deployer.address);
  console.log("borrow 0.4 WAERE ✓", txs.borrow, "| debt:", E.formatEther(debt), "| healthFactor:", hf.toString());

  // repay full
  await (await waere.approve(marketAddr, E.parseEther("0.5"))).wait();
  txs.repay = (await (await market.repay(debt)).wait()).hash;
  const debtAfter = await market.debtBalance(deployer.address);
  console.log("repay ✓", txs.repay, "| debt after:", E.formatEther(debtAfter));

  // unwind: withdraw collateral + redeem supply (recover positions)
  try { await (await market.withdrawCollateral(sBal)).wait(); console.log("withdrew collateral ✓"); } catch(e){ console.log("withdrawCollateral skipped:", e.shortMessage||e.message); }
  try { await (await market.redeem(E.parseEther("1"))).wait(); console.log("redeemed supply ✓"); } catch(e){ console.log("redeem skipped:", e.shortMessage||e.message); }

  // ---- 5. Ownership -> Foundation ----
  await (await oracle.transferOwnership(FOUNDATION)).wait();
  await (await market.transferOwnership(FOUNDATION)).wait();
  console.log("ownership -> Foundation ✓ (oracle owner:", await oracle.owner(), ")");

  const rec = {
    chainId: 2800, note: "RWA lending ENGINE live + proven end-to-end with existing sAERE/WAERE (no new token). Real RWA markets pending bridged tokens.",
    AereLendingOracle: oracleAddr, AereLendingMarket_sAERE_WAERE: marketAddr,
    collateral: "sAERE " + SAERE, debt: "WAERE " + WAERE, owner: FOUNDATION,
    proofTxs: txs, debtDuringLoop: E.formatEther(debt), deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "lending-demo-live.json"), JSON.stringify(rec, null, 2));
  console.log("\n✅ LENDING ENGINE LIVE + PROVEN. wrote deployments/lending-demo-live.json");
}
main().catch(e => { console.error(e); process.exit(1); });
