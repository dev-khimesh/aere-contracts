const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("AereCoreBookLens — one-call orderbook reader", () => {
  let alice, bob, carol, dave;
  let base, quote, sink, book, lens;

  // Same fixture parameters as corebook.test.js: 18-dec base+quote so
  // quote = price * qty / 1e18 — easy arithmetic.
  const PRICE_TICK = 1n;
  const LOT = 10n ** 18n;             // 1 whole base unit per lot
  const TAKER_FEE = 5;                // 5 bps
  const QUOTE_DEC_FACTOR = 10n ** 18n;
  const BASE_DEC_FACTOR = 10n ** 18n;
  const ASK_EMPTY = (1n << 128n) - 1n; // bestAsk sentinel when no asks

  // Mirror of AereCoreBookV0._nextOrderId: nonce PRE-increments (starts at 1),
  // orderId = uint128(keccak256(abi.encode(maker, nonce))).
  const orderIdOf = (maker, nonce) => {
    const enc = ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint128"], [maker, nonce]);
    return BigInt(ethers.keccak256(enc)) & ((1n << 128n) - 1n);
  };

  const placedId = (rc) =>
    rc.logs
      .map((l) => { try { return book.interface.parseLog(l); } catch { return null; } })
      .find((x) => x?.name === "OrderPlaced").args.orderId;

  beforeEach(async () => {
    [alice, bob, carol, dave] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20Lending");
    base  = await T.deploy("BASE", "BASE", 18); await base.waitForDeployment();
    quote = await T.deploy("QUOTE", "QUOTE", 18); await quote.waitForDeployment();
    const S = await ethers.getContractFactory("MockSinkSimple");
    sink  = await S.deploy(); await sink.waitForDeployment();
    const B = await ethers.getContractFactory("AereCoreBookV0");
    book = await B.deploy(
      await base.getAddress(), await quote.getAddress(), await sink.getAddress(),
      PRICE_TICK, LOT, TAKER_FEE, QUOTE_DEC_FACTOR, BASE_DEC_FACTOR
    );
    await book.waitForDeployment();
    const L = await ethers.getContractFactory("AereCoreBookLens");
    lens = await L.deploy(); await lens.waitForDeployment();

    for (const u of [alice, bob, carol, dave]) {
      await base.mint(u.address, ethers.parseUnits("1000000", 18));
      await quote.mint(u.address, ethers.parseUnits("1000000", 18));
      await base.connect(u).approve(await book.getAddress(), ethers.MaxUint256);
      await quote.connect(u).approve(await book.getAddress(), ethers.MaxUint256);
    }
  });

  /** Standard 3-maker ladder used by several tests:
   *  bids: 100 (alice 2 lots + bob 1 lot), 90 (carol 1 lot), 80 (alice 1 lot)
   *  asks: 110 (bob 1 lot + carol 2 lots), 120 (alice 1 lot), 130 (bob 1 lot)
   */
  async function placeLadder() {
    await book.connect(alice).place(0, 100n, 2n * LOT, 0);
    await book.connect(bob).place(0, 100n, LOT, 0);
    await book.connect(carol).place(0, 90n, LOT, 0);
    await book.connect(alice).place(0, 80n, LOT, 0);
    await book.connect(bob).place(1, 110n, LOT, 0);
    await book.connect(carol).place(1, 110n, 2n * LOT, 0);
    await book.connect(alice).place(1, 120n, LOT, 0);
    await book.connect(bob).place(1, 130n, LOT, 0);
  }

  it("marketInfo: one-shot metadata on empty book, then live top-of-book", async () => {
    let mi = await lens.marketInfo(await book.getAddress());
    expect(mi.base).to.equal(await base.getAddress());
    expect(mi.quote).to.equal(await quote.getAddress());
    expect(mi.sink).to.equal(await sink.getAddress());
    expect(mi.priceTick).to.equal(PRICE_TICK);
    expect(mi.lotSize).to.equal(LOT);
    expect(mi.takerFeeBps).to.equal(TAKER_FEE);
    expect(mi.bestBidPrice).to.equal(0n);          // no bids
    expect(mi.bestAskPrice).to.equal(ASK_EMPTY);   // sentinel — no asks
    expect(mi.pendingSinkFee).to.equal(0n);

    await placeLadder();
    // taker fill accrues a sink fee: quote = 110 wei, fee floors to 1 wei min.
    await book.connect(dave).iocFill(0, 110n, LOT);

    mi = await lens.marketInfo(await book.getAddress());
    expect(mi.bestBidPrice).to.equal(100n);
    expect(mi.bestAskPrice).to.equal(110n);
    expect(mi.pendingSinkFee).to.equal(await book.pendingSinkFee());
    expect(mi.pendingSinkFee).to.be.gt(0n);
  });

  it("depth: empty book returns four empty arrays", async () => {
    const d = await lens.depth(await book.getAddress(), 50);
    expect(d.bidPrices.length).to.equal(0);
    expect(d.bidQtys.length).to.equal(0);
    expect(d.askPrices.length).to.equal(0);
    expect(d.askQtys.length).to.equal(0);
  });

  it("depth: aggregates per-level quantities on both sides, best-first", async () => {
    await placeLadder();
    const d = await lens.depth(await book.getAddress(), 50);

    // Bids: descending from bestBid. Level 100 = alice 2 + bob 1 = 3 lots.
    expect(d.bidPrices.map(BigInt)).to.deep.equal([100n, 90n, 80n]);
    expect(d.bidQtys.map(BigInt)).to.deep.equal([3n * LOT, LOT, LOT]);
    // Asks: ascending from bestAsk. Level 110 = bob 1 + carol 2 = 3 lots.
    expect(d.askPrices.map(BigInt)).to.deep.equal([110n, 120n, 130n]);
    expect(d.askQtys.map(BigInt)).to.deep.equal([3n * LOT, LOT, LOT]);
  });

  it("depth: reflects cancels and partial fills", async () => {
    await placeLadder();
    // Partial fill: dave takes 2 lots at 110 → level 110 drops 3 → 1 lot
    // (bob's 1 lot fully filled, carol's 2 lots half filled).
    await book.connect(dave).iocFill(0, 110n, 2n * LOT);
    let d = await lens.depth(await book.getAddress(), 50);
    expect(d.askPrices.map(BigInt)).to.deep.equal([110n, 120n, 130n]);
    expect(d.askQtys.map(BigInt)).to.deep.equal([LOT, LOT, LOT]);

    // Cancel: carol pulls her 90 bid (default place() delay = 2 blocks).
    const id = orderIdOf(carol.address, 1n); // carol's first (and only) order
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);
    await book.connect(carol).cancel(id);
    d = await lens.depth(await book.getAddress(), 50);
    expect(d.bidPrices.map(BigInt)).to.deep.equal([100n, 80n]);
    expect(d.bidQtys.map(BigInt)).to.deep.equal([3n * LOT, LOT]);
  });

  it("depth: maxLevels limits output and clamps to MAX_LEVELS=50 (no revert)", async () => {
    // 60 ask levels, placed descending so each insert is the new list head
    // (O(1) populated-list insert). alice stays under the 256 open-order cap.
    for (let p = 1059n; p >= 1000n; p--) {
      await book.connect(alice).place(1, p, LOT, 0);
    }
    // maxLevels=7 → exactly the 7 best (lowest) asks, ascending.
    let d = await lens.depth(await book.getAddress(), 7);
    expect(d.askPrices.map(BigInt)).to.deep.equal([1000n, 1001n, 1002n, 1003n, 1004n, 1005n, 1006n]);
    expect(d.askQtys.every((q) => BigInt(q) === LOT)).to.equal(true);
    expect(d.bidPrices.length).to.equal(0);

    // maxLevels=1000 → clamped to 50 of the 60 levels, no revert.
    d = await lens.depth(await book.getAddress(), 1000);
    expect(d.askPrices.length).to.equal(50);
    expect(BigInt(d.askPrices[0])).to.equal(1000n);
    expect(BigInt(d.askPrices[49])).to.equal(1049n);
    expect(await lens.MAX_LEVELS()).to.equal(50n);

    // maxLevels=0 → empty, no revert.
    d = await lens.depth(await book.getAddress(), 0);
    expect(d.askPrices.length).to.equal(0);
  });

  it("depth: caps orders walked per level at MAX_ORDERS_PER_LEVEL=200 (bounded, no revert)", async () => {
    // 210 one-lot asks at a single price from 3 makers (70 each — under the
    // 256 per-maker cap). The lens must stop summing after 200 orders.
    for (let i = 0; i < 70; i++) {
      await book.connect(alice).place(1, 500n, LOT, 0);
      await book.connect(bob).place(1, 500n, LOT, 0);
      await book.connect(carol).place(1, 500n, LOT, 0);
    }
    const d = await lens.depth(await book.getAddress(), 50);
    expect(d.askPrices.map(BigInt)).to.deep.equal([500n]);
    expect(BigInt(d.askQtys[0])).to.equal(200n * LOT); // capped: 200 of 210
    expect(await lens.MAX_ORDERS_PER_LEVEL()).to.equal(200n);
  });

  it("openOrdersOf: derived ids match OrderPlaced events; parallel fields correct", async () => {
    const rc1 = await (await book.connect(alice).place(0, 100n, 2n * LOT, 0)).wait();
    const rc2 = await (await book.connect(alice).place(0, 80n, LOT, 0)).wait();
    const rc3 = await (await book.connect(alice).placeProtected(1, 120n, LOT, 0, 7)).wait();
    await book.connect(bob).place(1, 110n, LOT, 0); // noise from another maker

    const oo = await lens.openOrdersOf(await book.getAddress(), alice.address, 512);
    expect(oo.orderIds.length).to.equal(3);

    // ids: event-emitted AND independently derivable from (maker, nonce 1..3).
    expect(oo.orderIds.map(BigInt)).to.deep.equal([placedId(rc1), placedId(rc2), placedId(rc3)].map(BigInt));
    expect(oo.orderIds.map(BigInt)).to.deep.equal([1n, 2n, 3n].map((n) => orderIdOf(alice.address, n)));
    // lens.deriveOrderId agrees with the JS mirror.
    expect(await lens.deriveOrderId(alice.address, 1n)).to.equal(orderIdOf(alice.address, 1n));

    expect(oo.prices.map(BigInt)).to.deep.equal([100n, 80n, 120n]);
    expect(oo.quantities.map(BigInt)).to.deep.equal([2n * LOT, LOT, LOT]);
    expect(oo.sides.map(Number)).to.deep.equal([0, 0, 1]); // BUY, BUY, SELL
    expect(oo.placedAtBlocks.map(Number)).to.deep.equal([rc1.blockNumber, rc2.blockNumber, rc3.blockNumber]);
    // place() defaults to DEFAULT_CANCEL_DELAY_BLOCKS=2; placeProtected passed 7.
    expect(oo.cancelDelayBlocks.map(Number)).to.deep.equal([2, 2, 7]);

    // bob sees only his own order.
    const ooBob = await lens.openOrdersOf(await book.getAddress(), bob.address, 512);
    expect(ooBob.orderIds.map(BigInt)).to.deep.equal([orderIdOf(bob.address, 1n)]);
  });

  it("openOrdersOf: excludes cancelled + fully-filled, shows remaining qty after partial fill", async () => {
    await book.connect(bob).place(1, 110n, 2n * LOT, 0); // nonce 1
    await book.connect(bob).place(1, 120n, LOT, 0);      // nonce 2

    // Partial fill of nonce-1: dave takes 1 of its 2 lots.
    await book.connect(dave).iocFill(0, 110n, LOT);
    let oo = await lens.openOrdersOf(await book.getAddress(), bob.address, 512);
    expect(oo.orderIds.map(BigInt)).to.deep.equal([orderIdOf(bob.address, 1n), orderIdOf(bob.address, 2n)]);
    expect(oo.quantities.map(BigInt)).to.deep.equal([LOT, LOT]); // 2 lots → 1 unfilled

    // Cancel nonce-2 (default 2-block delay).
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);
    await book.connect(bob).cancel(orderIdOf(bob.address, 2n));
    oo = await lens.openOrdersOf(await book.getAddress(), bob.address, 512);
    expect(oo.orderIds.map(BigInt)).to.deep.equal([orderIdOf(bob.address, 1n)]);

    // Fully fill nonce-1's remainder → no open orders left.
    await book.connect(dave).iocFill(0, 110n, LOT);
    oo = await lens.openOrdersOf(await book.getAddress(), bob.address, 512);
    expect(oo.orderIds.length).to.equal(0);

    // dave's IOC takers never rested — nonces consumed but nothing open.
    const ooDave = await lens.openOrdersOf(await book.getAddress(), dave.address, 512);
    expect(ooDave.orderIds.length).to.equal(0);
    expect(await book.makerNonce(dave.address)).to.equal(2n);
  });

  it("openOrdersOf: maxScan bounds the nonce walk; oversized maxScan clamps (no revert)", async () => {
    // alice places 8 resting bids at distinct prices (nonces 1..8).
    for (let i = 0n; i < 8n; i++) {
      await book.connect(alice).place(0, 10n + i, LOT, 0);
    }
    // maxScan=5 → only nonces 1..5 scanned.
    let oo = await lens.openOrdersOf(await book.getAddress(), alice.address, 5);
    expect(oo.orderIds.map(BigInt)).to.deep.equal(
      [1n, 2n, 3n, 4n, 5n].map((n) => orderIdOf(alice.address, n))
    );
    // maxScan=10000 → clamped to MAX_NONCE_SCAN=512 internally, returns all 8.
    oo = await lens.openOrdersOf(await book.getAddress(), alice.address, 10000);
    expect(oo.orderIds.length).to.equal(8);
    expect(await lens.MAX_NONCE_SCAN()).to.equal(512n);

    // unknown maker → empty arrays, no revert.
    oo = await lens.openOrdersOf(await book.getAddress(), dave.address, 512);
    expect(oo.orderIds.length).to.equal(0);
  });

  it("claimableOf: mirrors the book's pull-pattern credit balances", async () => {
    const c = await lens.claimableOf(await book.getAddress(), alice.address);
    expect(c.claimableBase).to.equal(await book.claimableBase(alice.address));
    expect(c.claimableQuote).to.equal(await book.claimableQuote(alice.address));
    expect(c.claimableBase).to.equal(0n);
    expect(c.claimableQuote).to.equal(0n);
  });

  it("lens is stateless: one deployment serves a second market", async () => {
    // Second market with swapped tokens (QUOTE/BASE) — same lens instance.
    const B = await ethers.getContractFactory("AereCoreBookV0");
    const book2 = await B.deploy(
      await quote.getAddress(), await base.getAddress(), await sink.getAddress(),
      PRICE_TICK, LOT, TAKER_FEE, QUOTE_DEC_FACTOR, BASE_DEC_FACTOR
    );
    await book2.waitForDeployment();
    await base.connect(alice).approve(await book2.getAddress(), ethers.MaxUint256);
    await quote.connect(alice).approve(await book2.getAddress(), ethers.MaxUint256);

    await book.connect(alice).place(0, 100n, LOT, 0);   // bid on market 1
    await book2.connect(alice).place(1, 200n, LOT, 0);  // ask on market 2

    const d1 = await lens.depth(await book.getAddress(), 50);
    const d2 = await lens.depth(await book2.getAddress(), 50);
    expect(d1.bidPrices.map(BigInt)).to.deep.equal([100n]);
    expect(d1.askPrices.length).to.equal(0);
    expect(d2.askPrices.map(BigInt)).to.deep.equal([200n]);
    expect(d2.bidPrices.length).to.equal(0);

    const mi2 = await lens.marketInfo(await book2.getAddress());
    expect(mi2.base).to.equal(await quote.getAddress());
    expect(mi2.quote).to.equal(await base.getAddress());
  });
});
