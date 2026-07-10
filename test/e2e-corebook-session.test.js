const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * e2e-corebook-session.test.js — automated version of scripts/run-local-corebook.js.
 *
 * ONE full exchange session, run as ordered steps over SHARED state (deploy →
 * seed → partial fill → exact fill → IOC discard on both sides → blocked
 * payouts → cancel-delay → claim both tokens → flushFees → sweepDust safety →
 * conservation check). Every step asserts balances + book state + Lens reads.
 *
 * Uses the SAME market parameters as the local harness (18-dec base / 6-dec
 * quote, tick 1e14, lot 1e18, 5 bps taker fee) so the cross-decimal
 * PRICE_SCALE math is exercised, unlike corebook.test.js's 18/18 fixture.
 * Constructor invariant: tick * lot * quoteFactor = 1e14 * 1e18 * 1e6 = 1e38
 * >= PRICE_SCALE * baseFactor = 1e18 * 1e18 = 1e36  ✓
 *
 * Tokens are MockERC20Blocking — a per-recipient blocklist makes transfer()
 * return false, the only way to drive the book's push-to-claimable fallback
 * (_payOrCredit, R5 MED-8) and claim(bool) with non-zero amounts.
 *
 * All expected amounts below are HAND-COMPUTED literals (not re-derived from
 * the contract formula) so a math regression in the book cannot self-confirm:
 *   quote(P, Q) = P * Q * 1e6 / (1e18 * 1e18);  fee = ceil(quote * 5 / 10000)
 */
describe("e2e corebook session — local exchange stack (book + lens)", () => {
  let deployer, mm, taker;
  let base, quote, sink, book, lens;
  let bookAddr, baseAddr, quoteAddr;

  const PRICE_TICK = 10n ** 14n;
  const LOT = 10n ** 18n;
  const TAKER_FEE = 5; // bps
  const QUOTE_DEC = 6;
  const BASE_DEC = 18;
  const ASK_EMPTY = (1n << 128n) - 1n;

  const px = (s) => ethers.parseUnits(s, 18); // PRICE_SCALE price (tick multiple)
  const qty = (n) => BigInt(n) * LOT;

  // Mirror of AereCoreBookV0._nextOrderId (nonce PRE-increments, starts at 1).
  const orderIdOf = (maker, nonce) => {
    const enc = ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint128"], [maker, nonce]);
    return BigInt(ethers.keccak256(enc)) & ((1n << 128n) - 1n);
  };

  // Running expected wallet balances, updated step by step.
  const exp = {};

  async function assertWalletBalances() {
    expect(await base.balanceOf(mm.address)).to.equal(exp.mmBase);
    expect(await quote.balanceOf(mm.address)).to.equal(exp.mmQuote);
    expect(await base.balanceOf(taker.address)).to.equal(exp.takerBase);
    expect(await quote.balanceOf(taker.address)).to.equal(exp.takerQuote);
    expect(await base.balanceOf(deployer.address)).to.equal(exp.depBase);
    expect(await quote.balanceOf(deployer.address)).to.equal(exp.depQuote);
  }

  // Assert lens.depth(book) — and the book's own top-of-book — match exactly.
  async function assertDepth(expBids, expAsks) {
    const d = await lens.depth(bookAddr, 50);
    expect(d.bidPrices.map(BigInt)).to.deep.equal(expBids.map(([p]) => p));
    expect(d.bidQtys.map(BigInt)).to.deep.equal(expBids.map(([, q]) => q));
    expect(d.askPrices.map(BigInt)).to.deep.equal(expAsks.map(([p]) => p));
    expect(d.askQtys.map(BigInt)).to.deep.equal(expAsks.map(([, q]) => q));
    expect(await book.bestBid()).to.equal(expBids.length ? expBids[0][0] : 0n);
    expect(await book.bestAsk()).to.equal(expAsks.length ? expAsks[0][0] : ASK_EMPTY);
  }

  before(async () => {
    [deployer, mm, taker] = await ethers.getSigners();
  });

  it("step 1 — deploy: tokens + sink + book (invariant holds) + lens; empty book reads", async () => {
    const T = await ethers.getContractFactory("MockERC20Blocking");
    base = await T.deploy("Test AERE", "tAERE", BASE_DEC); await base.waitForDeployment();
    quote = await T.deploy("Test USD", "tUSD", QUOTE_DEC); await quote.waitForDeployment();
    const S = await ethers.getContractFactory("MockSinkSimple");
    sink = await S.deploy(); await sink.waitForDeployment();

    // Constructor invariant, computed before deploying:
    //   tick * lot * quoteFactor >= PRICE_SCALE * baseFactor
    const qf = 10n ** BigInt(QUOTE_DEC), bf = 10n ** BigInt(BASE_DEC);
    expect(PRICE_TICK * LOT * qf >= 10n ** 18n * bf).to.equal(true);

    const B = await ethers.getContractFactory("AereCoreBookV0");
    book = await B.deploy(
      await base.getAddress(), await quote.getAddress(), await sink.getAddress(),
      PRICE_TICK, LOT, TAKER_FEE, qf, bf
    );
    await book.waitForDeployment();
    const L = await ethers.getContractFactory("AereCoreBookLens");
    lens = await L.deploy(); await lens.waitForDeployment();

    bookAddr = await book.getAddress();
    baseAddr = await base.getAddress();
    quoteAddr = await quote.getAddress();

    // Fund + approve the 3 session accounts (mirrors the harness script).
    for (const u of [deployer, mm, taker]) {
      await base.mint(u.address, ethers.parseUnits("1000000", BASE_DEC));
      await quote.mint(u.address, ethers.parseUnits("1000000", QUOTE_DEC));
      await base.connect(u).approve(bookAddr, ethers.MaxUint256);
      await quote.connect(u).approve(bookAddr, ethers.MaxUint256);
    }
    exp.mmBase = exp.takerBase = exp.depBase = ethers.parseUnits("1000000", BASE_DEC);
    exp.mmQuote = exp.takerQuote = exp.depQuote = ethers.parseUnits("1000000", QUOTE_DEC);
    await assertWalletBalances();

    // Lens and book agree on the empty market.
    const mi = await lens.marketInfo(bookAddr);
    expect(mi.base).to.equal(baseAddr);
    expect(mi.quote).to.equal(quoteAddr);
    expect(mi.sink).to.equal(await sink.getAddress());
    expect(mi.priceTick).to.equal(PRICE_TICK);
    expect(mi.lotSize).to.equal(LOT);
    expect(mi.takerFeeBps).to.equal(TAKER_FEE);
    expect(mi.bestBidPrice).to.equal(0n);
    expect(mi.bestAskPrice).to.equal(ASK_EMPTY);
    expect(mi.pendingSinkFee).to.equal(0n);
    await assertDepth([], []);
  });

  it("step 2 — seed: two-sided ladder; depth + openOrdersOf mirror the book; exact escrow", async () => {
    // mm:       asks 0.5210 x5, 0.5220 x3;  bids 0.5190 x4, 0.5180 x2
    // deployer: ask  0.5230 x4;             bid  0.5170 x6
    await book.connect(mm).place(1, px("0.521"), qty(5), 0);
    await book.connect(mm).place(1, px("0.522"), qty(3), 0);
    await book.connect(mm).place(0, px("0.519"), qty(4), 0);
    await book.connect(mm).place(0, px("0.518"), qty(2), 0);
    await book.connect(deployer).place(1, px("0.523"), qty(4), 0);
    await book.connect(deployer).place(0, px("0.517"), qty(6), 0);

    await assertDepth(
      [[px("0.519"), qty(4)], [px("0.518"), qty(2)], [px("0.517"), qty(6)]],
      [[px("0.521"), qty(5)], [px("0.522"), qty(3)], [px("0.523"), qty(4)]]
    );

    // SELL locks base; resting BUY locks principal only (fee reserve + buffer
    // are refunded in the same tx). quote(0.519,4)=2_076_000, quote(0.518,2)=1_036_000.
    exp.mmBase -= qty(8);
    exp.mmQuote -= 2_076_000n + 1_036_000n;
    exp.depBase -= qty(4);
    exp.depQuote -= 3_102_000n; // quote(0.517, 6)
    await assertWalletBalances();
    expect(await book.openOrderCount(mm.address)).to.equal(4n);
    expect(await book.openOrderCount(deployer.address)).to.equal(2n);

    // Lens enumerates mm's resting orders with derived ids (nonces 1..4).
    const oo = await lens.openOrdersOf(bookAddr, mm.address, 512);
    expect(oo.orderIds.map(BigInt)).to.deep.equal([1n, 2n, 3n, 4n].map((n) => orderIdOf(mm.address, n)));
    expect(oo.prices.map(BigInt)).to.deep.equal([px("0.521"), px("0.522"), px("0.519"), px("0.518")]);
    expect(oo.quantities.map(BigInt)).to.deep.equal([qty(5), qty(3), qty(4), qty(2)]);
    expect(oo.sides.map(Number)).to.deep.equal([1, 1, 0, 0]);
    expect(oo.cancelDelayBlocks.map(Number)).to.deep.equal([2, 2, 2, 2]); // place() default
  });

  it("step 3 — partial fill: IOC BUY takes 2 of 5 lots at best ask 0.5210", async () => {
    // quote(0.521, 2) = 1_042_000; fee = ceil(1_042_000 * 5 / 10000) = 521.
    await expect(book.connect(taker).iocFill(0, px("0.521"), qty(2)))
      .to.emit(book, "Filled")
      .withArgs(orderIdOf(taker.address, 1n), orderIdOf(mm.address, 1n),
                taker.address, mm.address, 0, px("0.521"), qty(2), 521n);

    exp.takerBase += qty(2);
    exp.takerQuote -= 1_042_000n + 521n; // taker pays principal + fee, buffer refunded
    exp.mmQuote += 1_042_000n;           // maker receives FULL quote amount
    await assertWalletBalances();
    expect(await book.pendingSinkFee()).to.equal(521n);

    await assertDepth(
      [[px("0.519"), qty(4)], [px("0.518"), qty(2)], [px("0.517"), qty(6)]],
      [[px("0.521"), qty(3)], [px("0.522"), qty(3)], [px("0.523"), qty(4)]]
    );
    // The partially-filled maker order shows its UNFILLED remainder.
    const oo = await lens.openOrdersOf(bookAddr, mm.address, 512);
    expect(BigInt(oo.quantities[0])).to.equal(qty(3));
  });

  it("step 4 — exact fill: IOC BUY consumes the remaining 3 lots; level disappears", async () => {
    // quote(0.521, 3) = 1_563_000; fee = ceil(781.5) = 782.
    await expect(book.connect(taker).iocFill(0, px("0.521"), qty(3)))
      .to.emit(book, "Filled")
      .withArgs(orderIdOf(taker.address, 2n), orderIdOf(mm.address, 1n),
                taker.address, mm.address, 0, px("0.521"), qty(3), 782n);

    exp.takerBase += qty(3);
    exp.takerQuote -= 1_563_000n + 782n;
    exp.mmQuote += 1_563_000n;
    await assertWalletBalances();
    expect(await book.pendingSinkFee()).to.equal(521n + 782n);

    // 0.5210 fully consumed: order deleted, level unlinked, bestAsk advanced.
    expect((await book.getOrder(orderIdOf(mm.address, 1n))).exists).to.equal(false);
    expect(await book.openOrderCount(mm.address)).to.equal(3n);
    await assertDepth(
      [[px("0.519"), qty(4)], [px("0.518"), qty(2)], [px("0.517"), qty(6)]],
      [[px("0.522"), qty(3)], [px("0.523"), qty(4)]]
    );
  });

  it("step 5 — IOC remainder discard (BUY): fills 3 at 0.5220, discards 2, refunds unused lock", async () => {
    // quote(0.522, 3) = 1_566_000; fee = 783. Limit 0.5220 cannot reach 0.5230.
    await expect(book.connect(taker).iocFill(0, px("0.522"), qty(5)))
      .to.emit(book, "OrderDiscarded")
      .withArgs(orderIdOf(taker.address, 3n), taker.address, qty(2));

    exp.takerBase += qty(3);
    exp.takerQuote -= 1_566_000n + 783n; // unused principal for 2 lots refunded
    exp.mmQuote += 1_566_000n;
    await assertWalletBalances();
    expect(await book.pendingSinkFee()).to.equal(521n + 782n + 783n);

    // Nothing rested: IOC remainder never enters the book.
    expect(await book.openOrderCount(taker.address)).to.equal(0n);
    expect(await book.makerNonce(taker.address)).to.equal(3n);
    await assertDepth(
      [[px("0.519"), qty(4)], [px("0.518"), qty(2)], [px("0.517"), qty(6)]],
      [[px("0.523"), qty(4)]]
    );
  });

  it("step 6 — IOC SELL into blocked receivers: payouts land in claimable, not wallets", async () => {
    // Blocklist: mm cannot receive BASE, taker cannot receive QUOTE — drives
    // _payOrCredit's push-to-claimable fallback on both legs of the fill.
    await base.setBlocked(mm.address, true);
    await quote.setBlocked(taker.address, true);

    // SELL 6 at limit 0.5190: fills mm's 4-lot bid, discards 2 (base refunded
    // to taker — taker is only blocked on QUOTE). quote(0.519,4) = 2_076_000;
    // fee = 1038; taker proceeds = 2_074_962 → claimable.
    const tx = book.connect(taker).iocFill(1, px("0.519"), qty(6));
    await expect(tx).to.emit(book, "Filled")
      .withArgs(orderIdOf(taker.address, 4n), orderIdOf(mm.address, 3n),
                taker.address, mm.address, 1, px("0.519"), qty(4), 1038n);
    await expect(tx).to.emit(book, "ClaimableCredited").withArgs(mm.address, baseAddr, qty(4));
    await expect(tx).to.emit(book, "ClaimableCredited").withArgs(taker.address, quoteAddr, 2_074_962n);
    await expect(tx).to.emit(book, "OrderDiscarded")
      .withArgs(orderIdOf(taker.address, 4n), taker.address, qty(2));

    // Wallets: only the taker's base left (6 locked, 2 refunded). Payout legs
    // are in claimable, totals tracked so sweepDust can never touch them.
    exp.takerBase -= qty(4);
    await assertWalletBalances();
    expect(await book.claimableBase(mm.address)).to.equal(qty(4));
    expect(await book.claimableQuote(taker.address)).to.equal(2_074_962n);
    expect(await book.totalClaimableBase()).to.equal(qty(4));
    expect(await book.totalClaimableQuote()).to.equal(2_074_962n);
    const c1 = await lens.claimableOf(bookAddr, mm.address);
    const c2 = await lens.claimableOf(bookAddr, taker.address);
    expect(c1.claimableBase).to.equal(qty(4));
    expect(c2.claimableQuote).to.equal(2_074_962n);

    expect(await book.pendingSinkFee()).to.equal(521n + 782n + 783n + 1038n); // 3124
    await assertDepth(
      [[px("0.518"), qty(2)], [px("0.517"), qty(6)]],
      [[px("0.523"), qty(4)]]
    );
  });

  it("step 7 — cancel-delay: fresh order is locked for 2 blocks, then cancel refunds exactly", async () => {
    const before = await quote.balanceOf(mm.address);
    await book.connect(mm).place(0, px("0.51"), qty(1), 0); // nonce 5, default delay = 2
    const id = orderIdOf(mm.address, 5n);
    expect(await quote.balanceOf(mm.address)).to.equal(before - 510_000n); // quote(0.51, 1)
    await assertDepth(
      [[px("0.518"), qty(2)], [px("0.517"), qty(6)], [px("0.51"), qty(1)]],
      [[px("0.523"), qty(4)]]
    );

    // Next block: 1 < 2 blocks elapsed → CancelTooEarly.
    await expect(book.connect(mm).cancel(id)).to.be.revertedWithCustomError(book, "CancelTooEarly");

    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);
    await expect(book.connect(mm).cancel(id))
      .to.emit(book, "OrderCancelled").withArgs(id, mm.address, qty(1));
    expect(await quote.balanceOf(mm.address)).to.equal(before); // full principal back
    await assertDepth(
      [[px("0.518"), qty(2)], [px("0.517"), qty(6)]],
      [[px("0.523"), qty(4)]]
    );
  });

  it("step 8 — claim both tokens: blocked while blocked, paid once unblocked, then no-op", async () => {
    // Still blocked → claim restores the credit and reverts.
    await expect(book.connect(taker).claim(false)).to.be.revertedWithCustomError(book, "TransferFailed");
    expect(await book.claimableQuote(taker.address)).to.equal(2_074_962n);

    await base.setBlocked(mm.address, false);
    await quote.setBlocked(taker.address, false);

    await expect(book.connect(mm).claim(true))
      .to.emit(book, "Claimed").withArgs(mm.address, baseAddr, qty(4));
    await expect(book.connect(taker).claim(false))
      .to.emit(book, "Claimed").withArgs(taker.address, quoteAddr, 2_074_962n);

    exp.mmBase += qty(4);
    exp.takerQuote += 2_074_962n;
    await assertWalletBalances();
    expect(await book.claimableBase(mm.address)).to.equal(0n);
    expect(await book.claimableQuote(taker.address)).to.equal(0n);
    expect(await book.totalClaimableBase()).to.equal(0n);
    expect(await book.totalClaimableQuote()).to.equal(0n);
    const c = await lens.claimableOf(bookAddr, mm.address);
    expect(c.claimableBase).to.equal(0n);

    // Double-claim is a silent no-op (no revert, no event, no balance change).
    await expect(book.connect(mm).claim(true)).to.not.emit(book, "Claimed");
    await assertWalletBalances();
  });

  it("step 9 — flushFees: accrued taker fees land on the sink, exactly once", async () => {
    expect(await book.pendingSinkFee()).to.equal(3124n);
    await expect(book.connect(deployer).flushFees()) // permissionless
      .to.emit(book, "FeesFlushed").withArgs(3124n);
    expect(await quote.balanceOf(await sink.getAddress())).to.equal(3124n);
    expect(await sink.lastFlushAmount()).to.equal(3124n);
    expect(await book.pendingSinkFee()).to.equal(0n);
    // Idempotent: nothing pending → no-op.
    await expect(book.connect(deployer).flushFees()).to.not.emit(book, "FeesFlushed");
    expect(await quote.balanceOf(await sink.getAddress())).to.equal(3124n);
  });

  it("step 10 — sweepDust: reverts while book non-empty; safe no-op once empty + drained", async () => {
    await expect(book.sweepDust()).to.be.revertedWithCustomError(book, "BookNonEmpty");

    // Unwind the remaining resting orders (delays long elapsed).
    await book.connect(mm).cancel(orderIdOf(mm.address, 4n));        // bid 0.5180 x2
    exp.mmQuote += 1_036_000n;
    await book.connect(deployer).cancel(orderIdOf(deployer.address, 1n)); // ask 0.5230 x4
    exp.depBase += qty(4);
    await book.connect(deployer).cancel(orderIdOf(deployer.address, 2n)); // bid 0.5170 x6
    exp.depQuote += 3_102_000n;
    await assertWalletBalances();

    await assertDepth([], []);
    const ooMM = await lens.openOrdersOf(bookAddr, mm.address, 512);
    expect(ooMM.orderIds.length).to.equal(0);

    // With exact-tick prices and whole lots there is zero rounding dust, so
    // the contract must hold NOTHING — and sweepDust must move nothing.
    expect(await base.balanceOf(bookAddr)).to.equal(0n);
    expect(await quote.balanceOf(bookAddr)).to.equal(0n);
    await expect(book.sweepDust()).to.not.emit(book, "FeesFlushed");
    expect(await quote.balanceOf(await sink.getAddress())).to.equal(3124n); // unchanged
  });

  it("step 11 — conservation: the whole session reconciles to zero-sum", async () => {
    const M = ethers.parseUnits("1000000", BASE_DEC);
    const MQ = ethers.parseUnits("1000000", QUOTE_DEC);
    // mm sold 8 tAERE (4_171_000), bought 4 (2_076_000) → +2_095_000 / -4 base.
    expect(await base.balanceOf(mm.address)).to.equal(M - qty(4));
    expect(await quote.balanceOf(mm.address)).to.equal(MQ + 2_095_000n);
    // taker bought 8 (4_171_000 + 2_086 fees), sold 4 (2_074_962 net of fee).
    expect(await base.balanceOf(taker.address)).to.equal(M + qty(4));
    expect(await quote.balanceOf(taker.address)).to.equal(MQ - 2_098_124n);
    // deployer's orders never filled — fully restored.
    expect(await base.balanceOf(deployer.address)).to.equal(M);
    expect(await quote.balanceOf(deployer.address)).to.equal(MQ);
    // sink got every fee wei: 2_095_000 - 2_098_124 + 3_124 = 0.
    expect(await quote.balanceOf(await sink.getAddress())).to.equal(3124n);
  });
});
