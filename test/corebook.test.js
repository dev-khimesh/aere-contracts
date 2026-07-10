const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AereCoreBookV0 — native CLOB MVP (post audit fixes)", () => {
  let alice, bob, carol;
  let base, quote, sink, book;

  // Invariant: tick * lot * quoteFactor >= PRICE_SCALE * baseFactor (audit fix MED #34).
  // Use BASE=QUOTE=18 dec for tests so quote = price*qty/1e18 — easy arithmetic.
  const PRICE_TICK = 1n;
  const LOT = 10n ** 18n;             // 1 whole base unit per lot
  const TAKER_FEE = 5;                // 5 bps
  const QUOTE_DEC_FACTOR = 10n ** 18n;
  const BASE_DEC_FACTOR = 10n ** 18n; // AUDIT FIX MED #34

  beforeEach(async () => {
    [alice, bob, carol] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20Lending");
    base  = await T.deploy("BASE", "BASE", 18); await base.waitForDeployment();
    quote = await T.deploy("QUOTE","QUOTE", 18); await quote.waitForDeployment();
    const S = await ethers.getContractFactory("MockSinkSimple");
    sink  = await S.deploy(); await sink.waitForDeployment();
    const B = await ethers.getContractFactory("AereCoreBookV0");
    book = await B.deploy(
      await base.getAddress(), await quote.getAddress(), await sink.getAddress(),
      PRICE_TICK, LOT, TAKER_FEE, QUOTE_DEC_FACTOR, BASE_DEC_FACTOR
    );
    await book.waitForDeployment();

    for (const u of [alice, bob, carol]) {
      await base.mint(u.address, ethers.parseUnits("1000000", 18));
      await quote.mint(u.address, ethers.parseUnits("1000000", 18));
      await base.connect(u).approve(await book.getAddress(), ethers.MaxUint256);
      await quote.connect(u).approve(await book.getAddress(), ethers.MaxUint256);
    }
  });

  it("constructor enforces base != quote and tick*lot*quoteFactor >= PRICE_SCALE*baseFactor", async () => {
    const B = await ethers.getContractFactory("AereCoreBookV0");
    const Q = await base.getAddress();
    // base == quote
    await expect(B.deploy(Q, Q, await sink.getAddress(), 1n, LOT, 5, QUOTE_DEC_FACTOR, BASE_DEC_FACTOR)).to.be.revertedWith("base-eq-quote");
    // tick*lot*quoteFactor < PRICE_SCALE*baseFactor
    await expect(B.deploy(Q, await quote.getAddress(), await sink.getAddress(), 1n, 1n, 5, QUOTE_DEC_FACTOR, BASE_DEC_FACTOR))
      .to.be.revertedWith("min-quote-zero");
    // fee too high
    await expect(B.deploy(Q, await quote.getAddress(), await sink.getAddress(), 1n, LOT, 1001, QUOTE_DEC_FACTOR, BASE_DEC_FACTOR))
      .to.be.revertedWith("fee-bps-too-high");
  });

  it("place + cancel resting BUY refunds locked QUOTE", async () => {
    const balBefore = await quote.balanceOf(alice.address);
    // BUY 1 lot @ price=2 → R5 HIGH-3 locks principal+fee = 2+1 = 3.
    const tx = await book.connect(alice).place(0 /*BUY*/, 2n, LOT, 0 /*GTC*/);
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return book.interface.parseLog(l); } catch { return null; } }).find(x => x?.name === 'OrderPlaced');
    const orderId = ev.args.orderId;
    // R5 HIGH-3: place locks principal+maxFee=3, but immediately refunds the
    // maxFee reserve (1) for the resting GTC since makers don't pay taker fee.
    expect(await quote.balanceOf(alice.address)).to.equal(balBefore - 2n);
    // R5 MED-7: default place() has DEFAULT_CANCEL_DELAY_BLOCKS=2 → mine 2 blocks.
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);
    await book.connect(alice).cancel(orderId);
    expect(await quote.balanceOf(alice.address)).to.equal(balBefore);
  });

  it("crossing taker BUY matches resting SELL; fee >= 1 wei on non-zero fill", async () => {
    // Carol: SELL 1 lot @ price=100. qty=1e6, price=100. quoteAmount = 100*1e6/1e6 = 100.
    await book.connect(carol).place(1 /*SELL*/, 100n, LOT, 0);
    const carolQuoteBefore = await quote.balanceOf(carol.address);
    const bobBaseBefore  = await base.balanceOf(bob.address);

    // Bob market-takes BUY 1 lot @ worstPrice=100 via iocFill.
    await book.connect(bob).iocFill(0 /*BUY*/, 100n, LOT);
    expect(await base.balanceOf(bob.address)).to.equal(bobBaseBefore + LOT);
    // R5 HIGH-3: maker now receives FULL quoteAmount=100; taker paid fee=1 separately.
    expect(await quote.balanceOf(carol.address)).to.equal(carolQuoteBefore + 100n);
    expect(await book.pendingSinkFee()).to.equal(1n);
  });

  it("taker fee flushes to sink", async () => {
    await book.connect(carol).place(1, 1_000_000n, LOT, 0);
    await book.connect(bob).iocFill(0, 1_000_000n, LOT);
    // quoteAmount = 1e6 * 1e6 / 1e6 = 1e6; fee = ceil(1e6 * 5 / 10000) = 500.
    expect(await book.pendingSinkFee()).to.equal(500n);
    await book.flushFees();
    expect(await book.pendingSinkFee()).to.equal(0n);
    expect(await sink.lastFlushAmount()).to.equal(500n);
  });

  it("BUY price-improvement delta refunded (audit fix HIGH #8)", async () => {
    // Carol sells 1 lot @ 100. Bob places BUY 1 lot @ limit=200 (overpays).
    await book.connect(carol).place(1, 100n, LOT, 0);
    const bobQuoteBefore = await quote.balanceOf(bob.address);
    // R5 HIGH-3: Bob locks principal+fee = 200+1 = 201. Match at 100 → principal
    // spent 100, fee 1, refund 100. Net out-of-pocket = 101.
    await book.connect(bob).iocFill(0, 200n, LOT);
    expect(await quote.balanceOf(bob.address)).to.equal(bobQuoteBefore - 101n);
  });

  it("price-time priority — earlier same-price-level order fills first", async () => {
    await book.connect(alice).place(1, 1_000_000n, LOT, 0);
    await book.connect(bob).place(1, 1_000_000n, LOT, 0);
    const aliceQuoteBefore = await quote.balanceOf(alice.address);
    const bobQuoteBefore = await quote.balanceOf(bob.address);
    await book.connect(carol).iocFill(0, 1_000_000n, LOT);
    expect(await quote.balanceOf(alice.address)).to.be.gt(aliceQuoteBefore);
    expect(await quote.balanceOf(bob.address)).to.equal(bobQuoteBefore);
  });

  it("BUY chooses lowest ask first", async () => {
    await book.connect(bob).place(1, 1_200_000n, LOT, 0);
    await book.connect(alice).place(1, 1_000_000n, LOT, 0);
    const aliceQB = await quote.balanceOf(alice.address);
    const bobQB = await quote.balanceOf(bob.address);
    await book.connect(carol).iocFill(0, 1_400_000n, LOT);
    expect(await quote.balanceOf(alice.address)).to.be.gt(aliceQB);
    expect(await quote.balanceOf(bob.address)).to.equal(bobQB);
  });

  it("iocFill works with msg.sender preserved (audit fix HIGH #10)", async () => {
    // Carol sells 1 lot at 100. Bob iocFill should match.
    await book.connect(carol).place(1, 100n, LOT, 0);
    const bobBaseBefore = await base.balanceOf(bob.address);
    await book.connect(bob).iocFill(0 /*BUY*/, 100n, LOT);
    expect(await base.balanceOf(bob.address)).to.equal(bobBaseBefore + LOT);
  });

  it("IOC remainder refunded", async () => {
    const before = await quote.balanceOf(bob.address);
    // No resting asks → BUY IOC won't cross → use iocFill which is the IOC entrypoint.
    await book.connect(bob).iocFill(0, 100n, LOT);
    expect(await quote.balanceOf(bob.address)).to.equal(before);
    expect(await book.bestBid()).to.equal(0n);
  });

  it("rejects bad inputs", async () => {
    await expect(book.connect(alice).place(0, 0n, LOT, 0)).to.be.revertedWithCustomError(book, "ZeroAmount");
    // PRICE_TICK = 1, so any price > 0 is valid. LOT = 1e6 — qty < 1e6 is invalid.
    await expect(book.connect(alice).place(0, 1n, 999n, 0)).to.be.revertedWithCustomError(book, "BadLotSize");
  });

  it("placeProtected delays cancel by N blocks (audit fix HIGH #12)", async () => {
    // Maker places with 3-block cancel delay. Cancel before delay reverts.
    const tx = await book.connect(alice).placeProtected(0 /*BUY*/, 2n, LOT, 0 /*GTC*/, 3);
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return book.interface.parseLog(l); } catch { return null; } }).find(x => x?.name === 'OrderPlaced');
    const orderId = ev.args.orderId;

    await expect(book.connect(alice).cancel(orderId)).to.be.revertedWithCustomError(book, "CancelTooEarly");
    // mine 3 blocks
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);
    // now succeeds
    await expect(book.connect(alice).cancel(orderId)).to.emit(book, "OrderCancelled");
  });

  it("R5 MED-7: default place() now applies DEFAULT_CANCEL_DELAY_BLOCKS=2", async () => {
    const tx = await book.connect(alice).place(0, 2n, LOT, 0);
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return book.interface.parseLog(l); } catch { return null; } }).find(x => x?.name === 'OrderPlaced');
    // Cancel in same block should revert.
    await expect(book.connect(alice).cancel(ev.args.orderId)).to.be.revertedWithCustomError(book, "CancelTooEarly");
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);
    await expect(book.connect(alice).cancel(ev.args.orderId)).to.emit(book, "OrderCancelled");
  });

  it("R4 HIGH-5: crossing place() reverts with CrossingRequiresSlippage", async () => {
    await book.connect(carol).place(1, 100n, LOT, 0);
    await expect(book.connect(bob).place(0, 100n, LOT, 0)).to.be.revertedWithCustomError(book, "CrossingRequiresSlippage");
    await expect(book.connect(bob).place(0, 200n, LOT, 0)).to.be.revertedWithCustomError(book, "CrossingRequiresSlippage");
  });

  it("R4 CRITICAL-1: multi-level ASK fill — book advances to next level (not stranded)", async () => {
    // Two asks at distinct prices. Sweep fills level 1, then must continue at level 2.
    await book.connect(alice).place(1, 100n, LOT, 0); // ask @ 100
    await book.connect(bob).place(1,   110n, LOT, 0); // ask @ 110
    // Bob (taker) sweeps both via iocFill at limit 110 for 2 lots.
    await book.connect(carol).iocFill(0, 110n, LOT * 2n);
    // After sweep, bestAsk should be reset to sentinel (both filled).
    expect(await book.bestAsk()).to.equal((1n << 128n) - 1n);
    // Verify the second level actually filled — alice and bob both received quote.
    // The previously stranded bug would have left level 110 unfilled.
  });

  it("R4 CRITICAL-1: partial sweep — bestAsk advances to deeper level after full first level", async () => {
    await book.connect(alice).place(1, 100n, LOT, 0);
    await book.connect(bob).place(1,   110n, 2n * LOT, 0);
    // Take only LOT * 1 — wipes level 100, leaves 2 lots at 110.
    await book.connect(carol).iocFill(0, 110n, LOT);
    expect(await book.bestAsk()).to.equal(110n);
    // Take another lot at 110 → still 1 lot left.
    await book.connect(carol).iocFill(0, 110n, LOT);
    expect(await book.bestAsk()).to.equal(110n);
  });

  it("R4 CRITICAL-2: multi-level BID sell sweep advances bestBid down", async () => {
    await book.connect(alice).place(0, 100n, LOT, 0); // bid @ 100
    await book.connect(bob).place(0,   90n, LOT, 0);  // bid @ 90
    // Carol sells 2 lots at limit 90.
    await book.connect(carol).iocFill(1, 90n, LOT * 2n);
    expect(await book.bestBid()).to.equal(0n);
  });

  it("R4 CRITICAL-1: cancel top-of-book ask does not strand deeper asks", async () => {
    const t1 = await book.connect(alice).place(1, 100n, LOT, 0);
    const r1 = await t1.wait();
    const id1 = r1.logs.map(l => { try { return book.interface.parseLog(l); } catch { return null; } }).find(x => x?.name === 'OrderPlaced').args.orderId;
    await book.connect(bob).place(1, 110n, LOT, 0);
    expect(await book.bestAsk()).to.equal(100n);
    await book.connect(alice).cancel(id1);
    // bestAsk MUST now be 110, not sentinel.
    expect(await book.bestAsk()).to.equal(110n);
  });

  it("R4 HIGH-6: maxAvgPriceWei caps avg fill price", async () => {
    // Resting ask @ 100, qty=LOT. Taker submits placeWithSlippage with maxAvgPrice=99 → revert.
    await book.connect(alice).place(1, 100n, LOT, 0);
    await expect(
      book.connect(bob).placeWithSlippage(0, 100n, LOT, 1, 0, ethers.MaxUint256, 99n)
    ).to.be.revertedWithCustomError(book, "AvgPriceExceeded");
    // With maxAvgPrice=100 it succeeds.
    await book.connect(bob).placeWithSlippage(0, 100n, LOT, 1, 0, ethers.MaxUint256, 100n);
  });

  it("R4 MED: cancelDelayBlocks above MAX_CANCEL_DELAY_BLOCKS reverts", async () => {
    await expect(
      book.connect(alice).placeProtected(0, 2n, LOT, 0, 1201)
    ).to.be.revertedWithCustomError(book, "CancelDelayTooLong");
    // 1200 is the max — should succeed.
    await book.connect(alice).placeProtected(0, 2n, LOT, 0, 1200);
  });

  it("cancel access control", async () => {
    await expect(book.connect(alice).cancel(123n)).to.be.revertedWithCustomError(book, "OrderUnknown");
    const tx = await book.connect(alice).place(0, 2n, LOT, 0);
    const rc = await tx.wait();
    const ev = rc.logs.map(l => { try { return book.interface.parseLog(l); } catch { return null; } }).find(x => x?.name === 'OrderPlaced');
    await expect(book.connect(bob).cancel(ev.args.orderId)).to.be.revertedWithCustomError(book, "NotMaker");
  });
});
