/* eslint-disable no-console */
/**
 * run-local-corebook.js — LOCAL-ONLY full-exchange-stack harness.
 *
 * Deploys (on a LOCAL hardhat node only — NEVER mainnet):
 *   - MockERC20Lending  tAERE (18 dec)  — base  ("Test AERE")
 *   - MockERC20Lending  tUSD  (6 dec)   — quote ("Test USD"; cross-decimal
 *                                          pair on purpose: exercises the
 *                                          PRICE_SCALE math the UI must get right)
 *   - MockSinkSimple                    — sink (flush target; has code, so the
 *                                          book's SinkHasNoCode check passes)
 *   - AereCoreBookV0                    — the audited book (UNMODIFIED)
 *   - AereCoreBookLensV0                — per-market UI lens (trade.html ABI)
 *   - AereCoreBookLens                  — stateless shared lens (book passed
 *                                          as a parameter; one per chain)
 *
 * Then funds 3 demo accounts with both tokens + approves the book, seeds a
 * 12-level two-sided ladder around 0.52 tUSD/tAERE, executes a few crossing
 * iocFills (so Filled + fee history exists), and flushes fees once (so a
 * FeesFlushed log exists). Writes the address summary to BOTH:
 *   aerenew/contracts/local-corebook.json       lens = AereCoreBookLens (shared)
 *   aerenew/client/public/local-corebook.json   lens = AereCoreBookLensV0
 *                                               (trade.html?local=1 back-compat)
 * Shape: { book, lens, lensV0|lensShared, base, quote, sink, accounts:[...] }.
 * The same summary is printed to stdout.
 *
 * USAGE (two terminals, from aerenew/contracts):
 *   1) npx hardhat node                # start the local chain on :8545 first
 *   2) npx hardhat run scripts/run-local-corebook.js --network localhost
 *      (optional: LOOP=1 npx hardhat run ... keeps trading every ~3s so the
 *       page's polling visibly updates)
 *
 * Then open trade.html with ?local=1 (see client/public/trade.html header).
 * Running WITHOUT --network localhost uses the in-process hardhat network:
 * everything works but state evaporates when the script exits — fine for a
 * smoke test, useless for pointing a UI at.
 *
 * GUARD: refuses to run on any chainId other than 31337 (hardhat).
 */
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

// Market params. Constructor invariant (AUDIT FIX HIGH #7 + MED #34):
//   priceTick * lotSize * quoteFactor >= PRICE_SCALE * baseFactor
// For an 18-dec base / 6-dec quote pair:
//   tick = 1e14  → price increment 0.0001 quote per base (PRICE_SCALE 1e18)
//   lot  = 1e18  → 1 whole tAERE
//   1e14 * 1e18 * 1e6 = 1e38 >= 1e18 * 1e18 = 1e36  ✓
//   (minimum fill quote = 1e38 / 1e36 = 100 units = 0.0001 tUSD — non-zero ✓)
const PRICE_TICK = 10n ** 14n;
const LOT = 10n ** 18n;
const TAKER_FEE_BPS = 5; // 0.05%
const BASE_DEC = 18;
const QUOTE_DEC = 6;
const PRICE_SCALE = 10n ** 18n;

// human price → PRICE_SCALE uint, snapped to tick
function px(human) {
  const wei = ethers.parseUnits(String(human), 18);
  return (wei / PRICE_TICK) * PRICE_TICK;
}
// whole base units → smallest units, snapped to lot
function qty(units) {
  const v = ethers.parseUnits(String(units), BASE_DEC);
  return (v / LOT) * LOT;
}

async function main() {
  let chainId;
  try {
    ({ chainId } = await ethers.provider.getNetwork());
  } catch (e) {
    console.error("Cannot reach the RPC. Start the local chain first:\n  npx hardhat node\nthen re-run:\n  npx hardhat run scripts/run-local-corebook.js --network localhost");
    throw e;
  }
  if (chainId !== 31337n) {
    throw new Error(`REFUSING: chainId ${chainId} is not hardhat-local 31337. This harness never touches mainnet.`);
  }
  if (network.name === "hardhat") {
    console.warn("WARNING: running on the in-process hardhat network — state is discarded on exit. For a UI-pointable chain, run `npx hardhat node` and pass --network localhost.");
  }

  const [deployer, mm, taker] = await ethers.getSigners();
  console.log(`network=${network.name} chainId=${chainId}`);
  console.log(`deployer=${deployer.address}\nmm=${mm.address}\ntaker=${taker.address}`);

  const T = await ethers.getContractFactory("MockERC20Lending");
  const base = await T.deploy("Test AERE", "tAERE", BASE_DEC); await base.waitForDeployment();
  const quote = await T.deploy("Test USD", "tUSD", QUOTE_DEC); await quote.waitForDeployment();
  const S = await ethers.getContractFactory("MockSinkSimple");
  const sink = await S.deploy(); await sink.waitForDeployment();

  const B = await ethers.getContractFactory("AereCoreBookV0");
  const book = await B.deploy(
    await base.getAddress(), await quote.getAddress(), await sink.getAddress(),
    PRICE_TICK, LOT, TAKER_FEE_BPS, 10n ** BigInt(QUOTE_DEC), 10n ** BigInt(BASE_DEC)
  );
  await book.waitForDeployment();

  const L = await ethers.getContractFactory("AereCoreBookLensV0");
  const lens = await L.deploy(await book.getAddress()); await lens.waitForDeployment();
  // Stateless shared lens — one deployment serves every market (book is a param).
  const LS = await ethers.getContractFactory("AereCoreBookLens");
  const lensShared = await LS.deploy(); await lensShared.waitForDeployment();

  const bookAddr = await book.getAddress();
  console.log(`base  (tAERE) = ${await base.getAddress()}`);
  console.log(`quote (tUSD)  = ${await quote.getAddress()}`);
  console.log(`sink          = ${await sink.getAddress()}`);
  console.log(`book          = ${bookAddr}`);
  console.log(`lensV0        = ${await lens.getAddress()}`);
  console.log(`lens (shared) = ${await lensShared.getAddress()}`);

  // Fund + approve all three signers. To test from MetaMask, import one of
  // the hardhat node's printed private keys — its account is signer-funded
  // here too if it's among the first three; otherwise use faucetTo below.
  for (const u of [deployer, mm, taker]) {
    await (await base.mint(u.address, ethers.parseUnits("10000000", BASE_DEC))).wait();
    await (await quote.mint(u.address, ethers.parseUnits("10000000", QUOTE_DEC))).wait();
    await (await base.connect(u).approve(bookAddr, ethers.MaxUint256)).wait();
    await (await quote.connect(u).approve(bookAddr, ethers.MaxUint256)).wait();
  }
  // Optional faucet for an external MetaMask test wallet:
  //   FAUCET_TO=0x... npx hardhat run scripts/run-local-corebook.js --network localhost
  if (process.env.FAUCET_TO) {
    const who = ethers.getAddress(process.env.FAUCET_TO);
    await (await base.mint(who, ethers.parseUnits("1000000", BASE_DEC))).wait();
    await (await quote.mint(who, ethers.parseUnits("1000000", QUOTE_DEC))).wait();
    await (await deployer.sendTransaction({ to: who, value: ethers.parseEther("10") })).wait();
    console.log(`faucet: minted tAERE+tUSDC and sent 10 ETH gas to ${who}`);
  }

  // Seed a book around 0.52 (asks above, bids below), 12 levels each side.
  const MID = 0.52;
  for (let i = 1; i <= 12; i++) {
    const ask = px((MID + i * 0.0004).toFixed(4));
    const bid = px((MID - i * 0.0004).toFixed(4));
    const sz = qty(2000 + Math.floor(Math.random() * 30000));
    await (await book.connect(mm).placeProtected(1, ask, sz, 0, 0)).wait(); // SELL GTC, no delay (MM requote)
    await (await book.connect(mm).placeProtected(0, bid, sz, 0, 0)).wait(); // BUY GTC
  }
  console.log("seeded 12x12 book around", MID);

  // A few crossing fills so trade history + fees exist.
  await (await book.connect(taker).iocFill(0, px(MID + 0.001), qty(1500))).wait();  // market BUY
  await (await book.connect(taker).iocFill(1, px(MID - 0.001), qty(900))).wait();   // market SELL
  await (await book.connect(taker).iocFill(0, px(MID + 0.002), qty(3000))).wait();  // bigger BUY
  const pending = await book.pendingSinkFee();
  console.log(`pendingSinkFee after 3 fills = ${ethers.formatUnits(pending, QUOTE_DEC)} tUSD`);
  await (await book.connect(taker).flushFees()).wait(); // emit one FeesFlushed
  console.log("flushed fees once (FeesFlushed log exists)");

  // Address summary. Two files, one difference: trade.html?local=1 expects
  // `lens` to be the per-market AereCoreBookLensV0 (its ABI has no book
  // param), while the contracts-side summary uses the stateless shared
  // AereCoreBookLens as `lens`. Both files carry both addresses.
  const accounts = [
    { name: "deployer", address: deployer.address },
    { name: "mm", address: mm.address },
    { name: "taker", address: taker.address },
  ];
  const common = {
    book: bookAddr,
    base: await base.getAddress(),
    quote: await quote.getAddress(),
    sink: await sink.getAddress(),
    accounts,
  };
  const summary = { ...common, lens: await lensShared.getAddress(), lensV0: await lens.getAddress() };
  const summaryPath = path.join(__dirname, "..", "local-corebook.json");
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + "\n");
  console.log(`wrote ${summaryPath}`);

  // The file trade.html?local=1 fetches (lens = LensV0 for back-compat).
  const clientOut = { ...common, lens: await lens.getAddress(), lensShared: await lensShared.getAddress() };
  const outPath = path.join(__dirname, "..", "..", "client", "public", "local-corebook.json");
  fs.writeFileSync(outPath, JSON.stringify(clientOut, null, 2) + "\n");
  console.log(`wrote ${outPath}`);
  console.log(JSON.stringify(summary, null, 2));

  if (process.env.LOOP === "1") {
    console.log("LOOP=1 — trading every ~3s. Ctrl+C to stop.");
    let n = 0;
    // simple random-walk market maker + taker so the UI visibly updates
    for (;;) {
      await new Promise((r) => setTimeout(r, 3000));
      n++;
      try {
        const bb = await book.bestBid();
        const ba = await book.bestAsk();
        const ASK_EMPTY = (1n << 128n) - 1n;
        const mid = bb > 0n && ba !== ASK_EMPTY ? (bb + ba) / 2n : px(MID);
        const drift = BigInt(Math.floor((Math.random() - 0.5) * 8)) * PRICE_TICK;
        const newMid = mid + drift;
        const sz = qty(500 + Math.floor(Math.random() * 4000));
        if (n % 3 === 0) {
          // taker crosses
          const side = Math.random() > 0.5 ? 0 : 1;
          const worst = side === 0 ? ((newMid * 101n) / 100n / PRICE_TICK) * PRICE_TICK
                                   : ((newMid * 99n) / 100n / PRICE_TICK) * PRICE_TICK;
          await (await book.connect(taker).iocFill(side, worst, sz)).wait();
          console.log(`tick ${n}: iocFill side=${side} qty=${ethers.formatUnits(sz, BASE_DEC)}`);
        } else {
          // maker requotes one level
          const side = Math.random() > 0.5 ? 0 : 1;
          const off = BigInt(2 + Math.floor(Math.random() * 6)) * 4n * PRICE_TICK;
          const p = side === 0 ? newMid - off : newMid + off;
          await (await book.connect(mm).placeProtected(side, p, sz, 0, 0)).wait();
          console.log(`tick ${n}: quote side=${side} px=${ethers.formatUnits(p, 18)}`);
        }
      } catch (e) {
        console.log(`tick ${n}: skipped (${e.shortMessage || e.message})`);
      }
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
