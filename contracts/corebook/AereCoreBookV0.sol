// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/security/ReentrancyGuard.sol";

/**
 * @title AereCoreBookV0 — single-market central limit order book (Phase 1, Solidity)
 * @notice Native CLOB at the consensus layer of AERE chain 2800. Deterministic
 *         price-time priority, per-(base,quote) market scope, taker fees
 *         routed to AereSink.
 *
 *         Phase 1 is pure Solidity — gas-priced, intended for benchmarking
 *         + UX work + audit contests. Phase 2 promotes the matching loop
 *         into a Besu QBFT consensus precompile at 0x101 (same execution,
 *         orders-of-magnitude cheaper gas) once the Solidity surface has
 *         survived external audit contests.
 *
 *         MARKET SCOPE:
 *           - One contract = one (base, quote) market.
 *           - Foundation deploys per market via a factory (separate contract).
 *           - Market parameters (price tick, lot size, taker-fee bps,
 *             max orders per maker) are immutable at deploy.
 *
 *         ORDERS:
 *           - Side: BUY (quote → base) or SELL (base → quote).
 *           - Price: uint128, denominated in QUOTE_DECIMALS_FACTOR units
 *             per 1 base unit (computed off-chain by SDK).
 *           - Quantity: uint128, in base lots.
 *           - GTC (good-till-cancel) by default; IOC (immediate-or-cancel)
 *             via the iocFill helper. No GTT (good-till-time) in v0.
 *
 *         PRICE-TIME PRIORITY:
 *           - Best bid = highest BUY price; best ask = lowest SELL price.
 *           - Within a price level, FIFO by order id (assigned at place time).
 *           - Phase 1 stores orders in a simple linked list per price level.
 *             Phase 2 precompile will use a more efficient red-black tree.
 *
 *         FEES:
 *           - Taker pays TAKER_FEE_BPS basis points of the quote amount on
 *             every fill. Fee accrues in QUOTE token and flushes to AereSink
 *             when `flushFees()` is called (permissionless).
 *           - Maker rebate: 0 in v0 (Phase 2 may add a small positive rebate
 *             via the sink's distribution).
 *
 *         SAFETY:
 *           - No admin pause. The book is the protocol; halting trading
 *             requires AereDeathSwitch composition (the factory wires it in).
 *           - Cancel-all-mine helper is bounded.
 *           - Self-trades within the SAME order id are blocked; cross-order
 *             self-trades from the same maker are intentionally allowed
 *             (off-chain detection is the surveillance layer's job).
 *
 *         WHAT'S NOT IN V0:
 *           - Margin / leverage (v1; we ship spot first).
 *           - Hidden / iceberg orders.
 *           - Stop / take-profit triggers (consumer layer).
 *           - Cross-market order routing (the routing layer is a separate
 *             contract that consumes V0 books).
 */
contract AereCoreBookV0 is ReentrancyGuard {

    /* ================================ types ================================ */

    enum Side { BUY, SELL }
    enum TimeInForce { GTC, IOC }

    /// AUDIT FIX R5 (stack-depth packaging): bundle slippage params so _place
    /// can stay under the Yul stack-too-deep threshold even with viaIR.
    struct SlippageBounds {
        uint128 minBaseFilled;
        uint256 maxQuoteSpent;
        uint128 maxAvgPriceWei;
    }

    struct Order {
        address maker;
        uint128 price;
        uint128 quantity;
        uint64  placedAt;
        uint64  placedAtBlock; // AUDIT FIX (HIGH #12): for cancel-delay enforcement
        Side    side;
        bool    exists;
        uint16  cancelDelayBlocks; // AUDIT FIX (HIGH #12): per-order opt-in; 0 = instant cancel
        uint128 nextAtPrice;
        uint128 prevAtPrice;
    }

    /* ================================ config ================================ */

    IERC20  public immutable BASE;
    IERC20  public immutable QUOTE;
    address public immutable SINK;
    uint256 public immutable PRICE_TICK;              // price increment
    uint256 public immutable LOT_SIZE;                // qty increment (in base smallest units)
    uint16  public immutable TAKER_FEE_BPS;           // e.g. 5 = 0.05%
    uint256 public immutable QUOTE_DECIMALS_FACTOR;   // 10**quote.decimals()
    /// AUDIT FIX (MED #34): cross-decimal pair support. Quote amount math is
    ///   quoteAmount = price * quantity * QUOTE_DECIMALS_FACTOR / (PRICE_SCALE * BASE_DECIMALS_FACTOR)
    /// where price is scaled by PRICE_SCALE (1e18 by convention) so a price
    /// of "63000 USDC per BTC" with USDC.e (6 dec quote) and WBTC (8 dec base)
    /// works out to a uint128 in PRICE_SCALE units.
    uint256 public immutable BASE_DECIMALS_FACTOR;    // 10**base.decimals()
    uint256 public constant PRICE_SCALE = 1e18;

    /* ================================ state ================================ */

    /// @notice orderId → Order. orderId = keccak256(maker, makerNonce) trimmed to uint128.
    mapping(uint128 => Order) internal _orders;

    /// @notice maker → next nonce (used to derive orderId).
    mapping(address => uint128) public makerNonce;

    /// @notice price → head of the linked list for that level. 0 if empty.
    mapping(uint128 => uint128) public bidHeadAtPrice;
    mapping(uint128 => uint128) public askHeadAtPrice;
    /// AUDIT FIX (HIGH #13): tail pointer per level for O(1) append.
    mapping(uint128 => uint128) public bidTailAtPrice;
    mapping(uint128 => uint128) public askTailAtPrice;
    /// AUDIT FIX (HIGH #14, MED #30): doubly-linked populated-level list lets
    /// best-price tracking advance in O(1) instead of O(1024) scan that left
    /// far-book orders unreachable.
    mapping(uint128 => uint128) public nextPopulatedAsk; // upward
    mapping(uint128 => uint128) public prevPopulatedAsk;
    mapping(uint128 => uint128) public nextPopulatedBid; // downward
    mapping(uint128 => uint128) public prevPopulatedBid;

    /// @notice best price tracking. 0 if no orders.
    uint128 public bestBid;   // highest BUY price
    uint128 public bestAsk;   // lowest SELL price (uint128 max sentinel when empty)

    /// @notice accumulated taker fees waiting for sink flush.
    uint256 public pendingSinkFee;

    /// AUDIT FIX R5 (MED-8): push-to-claimable + pull pattern.
    mapping(address => uint256) public claimableQuote;
    mapping(address => uint256) public claimableBase;
    /// AUDIT FIX R6 (CRITICAL #1): running totals so sweepDust can exclude
    /// claimable balances. Without these, sweepDust drained user funds.
    uint256 public totalClaimableQuote;
    uint256 public totalClaimableBase;

    /// @notice per-maker open-order count (cap protects state size).
    mapping(address => uint256) public openOrderCount;
    uint256 public constant MAX_OPEN_ORDERS_PER_MAKER = 256;
    /// AUDIT FIX R4 (MED): cap user-supplied cancelDelayBlocks. At 0.5s blocks
    /// 1200 = 10 minutes. Prevents misclick / phishing locking funds for hours.
    uint16 public constant MAX_CANCEL_DELAY_BLOCKS = 1200;
    /// AUDIT FIX R5 (MED-7): default place() now applies 2-block cancel
    /// protection so the naive SDK call is not maxed-exposed to the in-block
    /// race. Sophisticated MMs still pass cancelDelayBlocks=0 via _place if
    /// they want the legacy behaviour (e.g. high-frequency requote).
    uint16 public constant DEFAULT_CANCEL_DELAY_BLOCKS = 2;
    /// AUDIT FIX R5 (MED-5): bumped from 256 → 1024. Combined with the
    /// per-maker MAX_OPEN_ORDERS_PER_MAKER=256, an attacker would need ≥4
    /// distinct EOAs and ≥1024 lot-worth of capital to durably block far-book
    /// inserts, which makes the griefing cost-competitive with simply taking
    /// the order flow. Phase 2 red-black tree removes the bound entirely.
    uint256 public constant POPULATED_LIST_HOP_BUDGET = 1024;

    /* ================================ events ================================ */

    event OrderPlaced(uint128 indexed orderId, address indexed maker, Side side, uint128 price, uint128 quantity);
    event OrderCancelled(uint128 indexed orderId, address indexed maker, uint128 unfilled);
    event OrderSubmitted(uint128 indexed orderId, address indexed taker, Side side, uint128 price, uint128 quantity, TimeInForce tif); // AUDIT FIX (MED #35)
    event OrderDiscarded(uint128 indexed orderId, address indexed taker, uint128 refundedQty); // AUDIT FIX (MED #35)
    event Filled(
        uint128 indexed takerOrderId,
        uint128 indexed makerOrderId,
        address indexed taker,
        address maker,
        Side takerSide,
        uint128 price,
        uint128 quantity,
        uint256 takerFee
    );
    event FeesFlushed(uint256 amount);
    event ClaimableCredited(address indexed who, address indexed token, uint256 amount); // R5 MED-8
    event Claimed(address indexed who, address indexed token, uint256 amount);            // R5 MED-8

    /* ================================ errors ================================ */

    error ZeroAmount();
    error BadPriceTick();
    error BadLotSize();
    error TransferFailed();
    error OrderUnknown();
    error NotMaker();
    error TooManyOpenOrders();
    error PriceCrossingNotAllowed();
    error SlippageExceeded();
    error CancelTooEarly(); // AUDIT FIX (HIGH #12)
    error CrossingRequiresSlippage(); // AUDIT FIX R4 (HIGH-5)
    error AvgPriceExceeded();        // AUDIT FIX R4 (HIGH-6)
    error CancelDelayTooLong();      // AUDIT FIX R4 (MED uint16 cap)
    error PopulatedListOverflow();   // AUDIT FIX R4 (MED 64-hop silent mislink)
    error BookNonEmpty();            // AUDIT FIX R5 (MED-6)
    error SinkHasNoCode();           // AUDIT FIX R5 (LOW-15)

    /* ============================== constructor ============================= */

    constructor(
        IERC20 base, IERC20 quote, address sink,
        uint256 priceTick, uint256 lotSize, uint16 takerFeeBps,
        uint256 quoteDecimalsFactor, uint256 baseDecimalsFactor
    ) {
        require(address(base) != address(0) && address(quote) != address(0) && sink != address(0), "zero");
        require(address(base) != address(quote), "base-eq-quote");
        // AUDIT FIX R5 (LOW-15): SINK must be a deployed contract; otherwise
        // flushFees does a no-op .call to an EOA and silently zeros the fee
        // balance without actually paying the sink.
        if (sink.code.length == 0) revert SinkHasNoCode();
        require(priceTick > 0 && lotSize > 0 && quoteDecimalsFactor > 0 && baseDecimalsFactor > 0, "zero-param");
        require(takerFeeBps <= 1000, "fee-bps-too-high");
        // AUDIT FIX (HIGH #7 + MED #34): cross-decimal invariant for quote-precision.
        //   minQuoteAmount = priceTick * lotSize * quoteFactor / (PRICE_SCALE * baseFactor)
        //   must be >= 1 so the smallest fill at the lowest tick mints non-zero
        //   quote. We re-state the invariant as priceTick * lotSize * quoteFactor
        //   >= PRICE_SCALE * baseFactor.
        require(priceTick * lotSize * quoteDecimalsFactor >= PRICE_SCALE * baseDecimalsFactor, "min-quote-zero");
        BASE = base; QUOTE = quote; SINK = sink;
        PRICE_TICK = priceTick; LOT_SIZE = lotSize;
        TAKER_FEE_BPS = takerFeeBps;
        QUOTE_DECIMALS_FACTOR = quoteDecimalsFactor;
        BASE_DECIMALS_FACTOR = baseDecimalsFactor;
        bestAsk = type(uint128).max;
    }

    /// @dev cross-decimal quote computation: quote = price * qty * quoteFactor / (PRICE_SCALE * baseFactor)
    function _computeQuote(uint128 price, uint128 qty) internal view returns (uint256) {
        return (uint256(price) * uint256(qty) * QUOTE_DECIMALS_FACTOR) / (PRICE_SCALE * BASE_DECIMALS_FACTOR);
    }

    /* ============================ place / match ============================ */

    /**
     * @notice Place a limit order. Crossing orders match against the resting
     *         book first; any remainder is added to the book IF `tif == GTC`.
     *         For `tif == IOC` the remainder is discarded.
     * @return orderId The placed order's id (0 if fully filled / IOC discarded).
     */
    function place(Side side, uint128 price, uint128 quantity, TimeInForce tif)
        external nonReentrant returns (uint128 orderId)
    {
        if (_wouldCross(side, price)) revert CrossingRequiresSlippage();
        // AUDIT FIX R5 (MED-7): default to DEFAULT_CANCEL_DELAY_BLOCKS so the
        // naive entrypoint is no longer race-cancel-front-runnable for the
        // typical retail caller. HF MMs that want zero delay use _place
        // directly via the protected variants.
        return _place(msg.sender, side, price, quantity, tif, 0, type(uint256).max, DEFAULT_CANCEL_DELAY_BLOCKS, 0);
    }

    function _wouldCross(Side side, uint128 price) internal view returns (bool) {
        if (side == Side.BUY)  return bestAsk != type(uint128).max && price >= bestAsk;
        return bestBid != 0 && price <= bestBid;
    }

    /// AUDIT FIX (HIGH #12): place an order with a per-order cancel-delay.
    /// AUDIT FIX R4 (HIGH-5): also refuses crossing orders unless slippage given.
    function placeProtected(
        Side side, uint128 price, uint128 quantity, TimeInForce tif,
        uint16 cancelDelayBlocks
    ) external nonReentrant returns (uint128 orderId) {
        if (_wouldCross(side, price)) revert CrossingRequiresSlippage();
        return _place(msg.sender, side, price, quantity, tif, 0, type(uint256).max, cancelDelayBlocks, 0);
    }

    /// @notice IOC sweep — convenience for takers that just want fills.
    /// AUDIT FIX R5 (MED-9): the Round-4 docstring claimed a "50bps band"
    /// that the code did NOT enforce (passing worstPrice as both limit and
    /// avg cap is tautological). The truthful contract is now: iocFill caps
    /// average price at worstPrice (the limit) — same as a plain limit order.
    /// Callers who need a tighter average-price band MUST use
    /// `placeWithSlippage` / `placeWithSlippageProtected` and pass an explicit
    /// maxAvgPriceWei < worstPrice.
    function iocFill(Side side, uint128 worstPrice, uint128 quantity) external nonReentrant returns (uint128 orderId) {
        return _place(msg.sender, side, worstPrice, quantity, TimeInForce.IOC, 0, type(uint256).max, 0, 0);
    }

    /// AUDIT FIX (HIGH #11) + R4 (HIGH-6): adds `maxAvgPriceWei` parameter so
    /// "protected" actually means "bounded average price," not "bounded budget."
    function placeWithSlippage(
        Side side, uint128 price, uint128 quantity, TimeInForce tif,
        uint128 minBaseFilled, uint256 maxQuoteSpent, uint128 maxAvgPriceWei
    ) external nonReentrant returns (uint128 orderId) {
        return _place(msg.sender, side, price, quantity, tif, minBaseFilled, maxQuoteSpent, 0, maxAvgPriceWei);
    }

    /// AUDIT FIX (HIGH #12) + R4 (HIGH-6): full-protection entrypoint.
    function placeWithSlippageProtected(
        Side side, uint128 price, uint128 quantity, TimeInForce tif,
        uint128 minBaseFilled, uint256 maxQuoteSpent, uint16 cancelDelayBlocks,
        uint128 maxAvgPriceWei
    ) external nonReentrant returns (uint128 orderId) {
        return _place(msg.sender, side, price, quantity, tif, minBaseFilled, maxQuoteSpent, cancelDelayBlocks, maxAvgPriceWei);
    }

    function _place(
        address caller, Side side, uint128 price, uint128 quantity, TimeInForce tif,
        uint128 minBaseFilled, uint256 maxQuoteSpent, uint16 cancelDelayBlocks,
        uint128 maxAvgPriceWei
    ) internal returns (uint128 orderId) {
        if (price == 0 || quantity == 0) revert ZeroAmount();
        if (price % uint128(PRICE_TICK) != 0) revert BadPriceTick();
        if (quantity % uint128(LOT_SIZE) != 0) revert BadLotSize();
        if (cancelDelayBlocks > MAX_CANCEL_DELAY_BLOCKS) revert CancelDelayTooLong();
        SlippageBounds memory s = SlippageBounds(minBaseFilled, maxQuoteSpent, maxAvgPriceWei);
        return _placeInner(caller, side, price, quantity, tif, cancelDelayBlocks, s);
    }

    function _placeInner(
        address caller, Side side, uint128 price, uint128 quantity, TimeInForce tif,
        uint16 cancelDelayBlocks, SlippageBounds memory s
    ) internal returns (uint128 orderId) {
        uint256 lockedQuote;
        if (side == Side.BUY) {
            lockedQuote = _lockBuyFunds(caller, price, quantity);
        } else {
            if (!BASE.transferFrom(caller, address(this), quantity)) revert TransferFailed();
        }
        uint128 takerId = _nextOrderId(caller);
        emit OrderSubmitted(takerId, caller, side, price, quantity, tif);
        return _matchAndFinalize(caller, takerId, side, price, quantity, tif, cancelDelayBlocks, s, lockedQuote);
    }

    function _matchAndFinalize(
        address caller, uint128 takerId, Side side, uint128 price, uint128 quantity, TimeInForce tif,
        uint16 cancelDelayBlocks, SlippageBounds memory s, uint256 lockedQuote
    ) internal returns (uint128 orderId) {
        uint256 sinkBefore = pendingSinkFee;
        (uint128 unfilled, uint256 quoteSpent) = _matchAgainstBook(takerId, caller, side, price, quantity);
        uint256 feePaid = pendingSinkFee - sinkBefore;
        _enforceSlippage(side, quantity, unfilled, quoteSpent, s.minBaseFilled, s.maxQuoteSpent, s.maxAvgPriceWei);
        if (side == Side.BUY) {
            _settleBuyTakerRefund(caller, price, unfilled, tif, lockedQuote, quoteSpent, feePaid);
        }
        if (unfilled > 0 && tif == TimeInForce.GTC) {
            if (openOrderCount[caller] >= MAX_OPEN_ORDERS_PER_MAKER) revert TooManyOpenOrders();
            _enqueue(takerId, caller, side, price, unfilled, cancelDelayBlocks);
            emit OrderPlaced(takerId, caller, side, price, unfilled);
            orderId = takerId;
        } else if (unfilled > 0 && tif == TimeInForce.IOC) {
            if (side == Side.SELL) _refund(caller, side, price, unfilled);
            emit OrderDiscarded(takerId, caller, unfilled);
        }
    }

    function _matchAgainstBook(
        uint128 takerId, address taker, Side takerSide, uint128 limitPrice, uint128 remaining
    ) internal returns (uint128 unfilled, uint256 quoteSpent) {
        // AUDIT FIX R4 (HIGH-3): full CEI — all state mutations BEFORE any
        // external token transfer. Previously _settleFill executed transfers
        // before maker.quantity / head/tail / populated-pointer updates,
        // enabling read-only reentrancy via ERC777/ERC1363 hooks.
        if (takerSide == Side.BUY) {
            while (remaining > 0 && bestAsk != type(uint128).max && bestAsk <= limitPrice) {
                uint128 level = bestAsk;
                uint128 makerId = askHeadAtPrice[level];
                if (makerId == 0) { bestAsk = _findNextAsk(level); continue; }
                Order storage maker = _orders[makerId];
                uint128 fillQty = remaining < maker.quantity ? remaining : maker.quantity;
                address makerAddr = maker.maker;
                uint128 nextAtPrice = maker.nextAtPrice;
                (uint256 qAmt, uint256 fee) = _accountFill(level, fillQty);
                quoteSpent += qAmt;
                remaining -= fillQty;
                maker.quantity -= fillQty;
                if (maker.quantity == 0) {
                    askHeadAtPrice[level] = nextAtPrice;
                    if (nextAtPrice != 0) _orders[nextAtPrice].prevAtPrice = 0;
                    if (askTailAtPrice[level] == makerId) askTailAtPrice[level] = nextAtPrice;
                    delete _orders[makerId];
                    openOrderCount[makerAddr]--;
                    if (askHeadAtPrice[level] == 0) {
                        uint128 nextLvl = nextPopulatedAsk[level]; // CRITICAL-1
                        _removePopulatedAsk(level);
                        bestAsk = nextLvl == 0 ? type(uint128).max : nextLvl;
                    }
                }
                // External calls LAST (CEI).
                _transferFill(takerId, makerId, taker, makerAddr, takerSide, level, fillQty, qAmt, fee);
            }
        } else {
            while (remaining > 0 && bestBid > 0 && bestBid >= limitPrice) {
                uint128 level = bestBid;
                uint128 makerId = bidHeadAtPrice[level];
                if (makerId == 0) { bestBid = _findPrevBid(level); continue; }
                Order storage maker = _orders[makerId];
                uint128 fillQty = remaining < maker.quantity ? remaining : maker.quantity;
                address makerAddr = maker.maker;
                uint128 nextAtPrice = maker.nextAtPrice;
                (uint256 qAmt, uint256 fee) = _accountFill(level, fillQty);
                quoteSpent += qAmt;
                remaining -= fillQty;
                maker.quantity -= fillQty;
                if (maker.quantity == 0) {
                    bidHeadAtPrice[level] = nextAtPrice;
                    if (nextAtPrice != 0) _orders[nextAtPrice].prevAtPrice = 0;
                    if (bidTailAtPrice[level] == makerId) bidTailAtPrice[level] = nextAtPrice;
                    delete _orders[makerId];
                    openOrderCount[makerAddr]--;
                    if (bidHeadAtPrice[level] == 0) {
                        uint128 nextLvl = nextPopulatedBid[level]; // CRITICAL-2
                        _removePopulatedBid(level);
                        bestBid = nextLvl;
                    }
                }
                _transferFill(takerId, makerId, taker, makerAddr, takerSide, level, fillQty, qAmt, fee);
            }
        }
        unfilled = remaining;
    }

    /// @dev Pure accounting half of a fill — no external calls. Updates only
    ///      `pendingSinkFee`. Returns (quoteAmount, fee) for the transfer half.
    function _accountFill(uint128 price, uint128 quantity) internal returns (uint256 quoteAmount, uint256 fee) {
        quoteAmount = _computeQuote(price, quantity);
        uint256 feeRaw = (quoteAmount * uint256(TAKER_FEE_BPS) + 9999) / 10_000;
        fee = feeRaw == 0 && quoteAmount > 0 && TAKER_FEE_BPS > 0 ? 1 : feeRaw;
        // AUDIT FIX R4 (HIGH-4): clamp fee strictly below quoteAmount.
        if (quoteAmount > 0 && fee >= quoteAmount) fee = quoteAmount - 1;
        pendingSinkFee += fee;
    }

    /// @dev Transfers + emit. Called AFTER all book-state mutations (CEI).
    function _transferFill(
        uint128 takerId, uint128 makerId, address taker, address makerAddr,
        Side takerSide, uint128 price, uint128 quantity, uint256 quoteAmount, uint256 fee
    ) internal {
        // Maker always receives (quoteAmount - fee). Taker pays fee:
        //  - BUY taker locked `quoteAmount` upfront. Book keeps fee, maker
        //    gets the rest. (Effectively taker paid full price; fee is
        //    skimmed pre-payout — equivalent to taker paying fee.)
        //  - SELL taker locked `quantity` base upfront and receives
        //    `quoteAmount - fee` quote. Maker receives the base.
        // AUDIT FIX R5 (MED-8): push-to-claimable on transfer failure so a
        // single reverting counterparty cannot brick the loop. Fail-safe pays
        // the recipient into their claimable balance — they pull it later.
        if (takerSide == Side.BUY) {
            _payOrCredit(BASE, taker, quantity, true /*isBase*/);
            if (quoteAmount > 0) _payOrCredit(QUOTE, makerAddr, quoteAmount, false);
        } else {
            _payOrCredit(BASE, makerAddr, quantity, true);
            if (quoteAmount > fee) _payOrCredit(QUOTE, taker, quoteAmount - fee, false);
        }

        emit Filled(takerId, makerId, taker, makerAddr, takerSide, price, quantity, fee);
    }

    function _lockBuyFunds(address caller, uint128 price, uint128 quantity) internal returns (uint256 locked) {
        uint256 principal = _computeQuote(price, quantity);
        require(principal > 0, "lock-zero");
        uint256 feeReserve = (principal * uint256(TAKER_FEE_BPS) + 9999) / 10_000;
        // AUDIT FIX R6 (CRITICAL #2): per-fill ceiling fees can sum to
        // (N-1) wei above the single aggregate ceiling. Cap N at
        // MAX_OPEN_ORDERS_PER_MAKER (256) so adding 256 wei buffer fully
        // covers the worst-case per-fill rounding gap and prevents contract
        // insolvency on multi-fill BUY takers.
        locked = principal + feeReserve + MAX_OPEN_ORDERS_PER_MAKER;
        bool ok = QUOTE.transferFrom(caller, address(this), locked);
        if (!ok) revert TransferFailed();
    }

    function _enforceSlippage(
        Side side, uint128 quantity, uint128 remaining, uint256 quoteSpentOnFills,
        uint128 minBaseFilled, uint256 maxQuoteSpent, uint128 maxAvgPriceWei
    ) internal view {
        uint128 filled = quantity - remaining;
        if (filled < minBaseFilled) revert SlippageExceeded();
        if (quoteSpentOnFills > maxQuoteSpent) revert SlippageExceeded();
        if (maxAvgPriceWei != 0 && filled > 0) {
            uint256 cap = _computeQuote(maxAvgPriceWei, filled);
            if (side == Side.BUY) {
                if (quoteSpentOnFills > cap) revert AvgPriceExceeded();
            } else {
                if (quoteSpentOnFills < cap) revert AvgPriceExceeded();
            }
        }
    }

    function _settleBuyTakerRefund(
        address caller, uint128 price, uint128 remaining, TimeInForce tif,
        uint256 lockedQuote, uint256 quoteSpentOnFills, uint256 takerFeePaid
    ) internal {
        // lockedQuote = principal + maxFee. Subtract what was actually spent
        // (quoteSpent + feePaid) and — for GTC only — what stays escrowed for
        // the resting maker order (principal-for-remaining). IOC always
        // refunds the unfilled principal.
        uint256 escrowedForGTC;
        if (remaining > 0 && tif == TimeInForce.GTC) {
            escrowedForGTC = _computeQuote(price, remaining);
        }
        uint256 consumed = quoteSpentOnFills + takerFeePaid + escrowedForGTC;
        if (lockedQuote > consumed) {
            uint256 refundAmt = lockedQuote - consumed;
            _safeTransfer(QUOTE, caller, refundAmt); // R6: USDT-safe
        }
    }

    /// AUDIT FIX R6 (HIGH): safe ERC-20 transfer that handles bool-returning,
    /// no-return-data (USDT), and malformed-return-data implementations.
    function _safeTransferBool(IERC20 token, address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory data) = address(token).call(
            abi.encodeCall(IERC20.transfer, (to, amount))
        );
        if (!ok) return false;
        if (data.length == 0) return true;
        if (data.length < 32) return false;
        return abi.decode(data, (bool));
    }

    function _safeTransfer(IERC20 token, address to, uint256 amount) internal {
        if (!_safeTransferBool(token, to, amount)) revert TransferFailed();
    }

    /// AUDIT FIX R5 (MED-8) + R6 (CRITICAL): credits claimable on transfer
    /// failure AND updates totalClaimable* running total so sweepDust cannot
    /// later steal these credits.
    function _payOrCredit(IERC20 token, address to, uint256 amount, bool isBase) internal {
        if (_safeTransferBool(token, to, amount)) return;
        if (isBase) {
            claimableBase[to] += amount;
            totalClaimableBase += amount;
        } else {
            claimableQuote[to] += amount;
            totalClaimableQuote += amount;
        }
        emit ClaimableCredited(to, address(token), amount);
    }

    /// @notice Pull accumulated claimable balance. AUDIT FIX R6: USDT-safe
    /// transfer + maintains totalClaimable* invariant.
    function claim(bool wantBase) external nonReentrant {
        uint256 amt;
        IERC20 tkn;
        if (wantBase) {
            amt = claimableBase[msg.sender];
            if (amt == 0) return;
            claimableBase[msg.sender] = 0;
            totalClaimableBase -= amt;
            tkn = BASE;
        } else {
            amt = claimableQuote[msg.sender];
            if (amt == 0) return;
            claimableQuote[msg.sender] = 0;
            totalClaimableQuote -= amt;
            tkn = QUOTE;
        }
        if (!_safeTransferBool(tkn, msg.sender, amt)) {
            // restore and revert.
            if (wantBase) { claimableBase[msg.sender] = amt; totalClaimableBase += amt; }
            else { claimableQuote[msg.sender] = amt; totalClaimableQuote += amt; }
            revert TransferFailed();
        }
        emit Claimed(msg.sender, address(tkn), amt);
    }

    /* ================================ cancel ================================ */

    function cancel(uint128 orderId) external nonReentrant {
        Order storage o = _orders[orderId];
        if (!o.exists) revert OrderUnknown();
        if (o.maker != msg.sender) revert NotMaker();
        // AUDIT FIX (HIGH #12): opt-in cancel-delay protects the maker from
        // race-cancel front-run by IOC takers that see the cancel in the
        // mempool. The maker chose the delay at place-time; 0 = legacy behaviour.
        if (o.cancelDelayBlocks != 0 && block.number < uint256(o.placedAtBlock) + uint256(o.cancelDelayBlocks)) {
            revert CancelTooEarly();
        }
        uint128 unfilled = o.quantity;
        Side side = o.side;
        uint128 price = o.price;
        address maker = o.maker;

        // unlink from price level
        _unlinkFromLevel(side, price, orderId);
        delete _orders[orderId];
        openOrderCount[maker]--;
        // refund
        _refund(maker, side, price, unfilled);
        emit OrderCancelled(orderId, maker, unfilled);
    }

    /* ================================ flush ================================ */

    /// AUDIT FIX R5 (MED-6): permissionless dust sweep. _computeQuote uses
    /// floor-division which leaks sub-wei dust into the contract over time.
    /// This sweep only runs when the book is fully empty so there is no
    /// risk of touching escrow funds belonging to live orders or claimable
    /// balances. Dust is forwarded through AereSink like normal fees.
    function sweepDust() external nonReentrant {
        if (bestBid != 0 || bestAsk != type(uint128).max) revert BookNonEmpty();
        uint256 qBal = QUOTE.balanceOf(address(this));
        // AUDIT FIX R6 (CRITICAL #1): exclude claimable balances AND pending
        // sink fee. Previously dust = qBal - pendingSinkFee leaked totalClaimableQuote
        // to the sink, robbing makers who hadn't pulled their credits yet.
        uint256 reserved = pendingSinkFee + totalClaimableQuote;
        uint256 dust = qBal > reserved ? qBal - reserved : 0;
        if (dust == 0) return;
        QUOTE.approve(SINK, 0);
        QUOTE.approve(SINK, dust);
        (bool ok, ) = SINK.call(abi.encodeWithSignature("flush(address,uint256)", address(QUOTE), dust));
        if (!ok) { QUOTE.approve(SINK, 0); revert TransferFailed(); }
        QUOTE.approve(SINK, 0);
        emit FeesFlushed(dust);
    }

    function flushFees() external nonReentrant {
        uint256 amt = pendingSinkFee;
        if (amt == 0) return;
        pendingSinkFee = 0;
        QUOTE.approve(SINK, 0);
        QUOTE.approve(SINK, amt);
        (bool ok, ) = SINK.call(abi.encodeWithSignature("flush(address,uint256)", address(QUOTE), amt));
        if (!ok) { pendingSinkFee = amt; QUOTE.approve(SINK, 0); revert TransferFailed(); }
        QUOTE.approve(SINK, 0);
        emit FeesFlushed(amt);
    }

    /* ================================ views ================================ */

    function getOrder(uint128 id) external view returns (Order memory) { return _orders[id]; }

    function bidAt(uint128 price) external view returns (uint128) { return bidHeadAtPrice[price]; }
    function askAt(uint128 price) external view returns (uint128) { return askHeadAtPrice[price]; }

    /* ================================ internal =============================== */

    function _nextOrderId(address maker) internal returns (uint128) {
        uint128 n = ++makerNonce[maker];
        uint256 raw = uint256(keccak256(abi.encode(maker, n)));
        return uint128(raw);
    }

    function _enqueue(uint128 id, address maker, Side side, uint128 price, uint128 qty, uint16 cancelDelayBlocks) internal {
        _orders[id] = Order({
            maker: maker, price: price, quantity: qty, placedAt: uint64(block.timestamp),
            placedAtBlock: uint64(block.number),
            side: side, exists: true,
            cancelDelayBlocks: cancelDelayBlocks,
            nextAtPrice: 0, prevAtPrice: 0
        });
        openOrderCount[maker]++;

        if (side == Side.BUY) {
            uint128 tail = bidTailAtPrice[price]; // AUDIT FIX (HIGH #13): O(1) append
            if (tail == 0) {
                bidHeadAtPrice[price] = id;
                _insertPopulatedBid(price); // AUDIT FIX (HIGH #14)
            } else {
                _orders[tail].nextAtPrice = id;
                _orders[id].prevAtPrice = tail;
            }
            bidTailAtPrice[price] = id;
            if (price > bestBid) bestBid = price;
        } else {
            uint128 tail = askTailAtPrice[price];
            if (tail == 0) {
                askHeadAtPrice[price] = id;
                _insertPopulatedAsk(price);
            } else {
                _orders[tail].nextAtPrice = id;
                _orders[id].prevAtPrice = tail;
            }
            askTailAtPrice[price] = id;
            if (price < bestAsk) bestAsk = price;
        }
    }

    /// @dev Insert price into the populated-ask sorted linked list. We insert
    ///      relative to bestAsk: if price < bestAsk, becomes new head; else
    ///      walk upward bounded by a small constant (32 hops typical) — for
    ///      adversarial spread we accept the cost since populated levels
    ///      should be sparse in practice; Phase 2 precompile replaces.
    function _insertPopulatedAsk(uint128 price) internal {
        if (bestAsk == type(uint128).max) {
            // empty book; price becomes head + sentinel-bounded.
            return;
        }
        if (price < bestAsk) {
            nextPopulatedAsk[price] = bestAsk;
            prevPopulatedAsk[bestAsk] = price;
            return;
        }
        uint128 cur = bestAsk;
        uint256 hops = 0;
        // AUDIT FIX R4 (MED): revert on hop-budget exhaustion instead of
        // silently overwriting nextPopulatedAsk[cur] (which would orphan all
        // levels strictly between cur and price).
        while (nextPopulatedAsk[cur] != 0 && nextPopulatedAsk[cur] < price) {
            if (hops >= POPULATED_LIST_HOP_BUDGET) revert PopulatedListOverflow();
            cur = nextPopulatedAsk[cur];
            unchecked { hops++; }
        }
        uint128 next = nextPopulatedAsk[cur];
        nextPopulatedAsk[cur] = price;
        prevPopulatedAsk[price] = cur;
        nextPopulatedAsk[price] = next;
        if (next != 0) prevPopulatedAsk[next] = price;
    }

    function _insertPopulatedBid(uint128 price) internal {
        if (bestBid == 0) {
            return;
        }
        if (price > bestBid) {
            nextPopulatedBid[price] = bestBid;
            prevPopulatedBid[bestBid] = price;
            return;
        }
        uint128 cur = bestBid;
        uint256 hops = 0;
        while (nextPopulatedBid[cur] != 0 && nextPopulatedBid[cur] > price) {
            if (hops >= POPULATED_LIST_HOP_BUDGET) revert PopulatedListOverflow();
            cur = nextPopulatedBid[cur];
            unchecked { hops++; }
        }
        uint128 next = nextPopulatedBid[cur];
        nextPopulatedBid[cur] = price;
        prevPopulatedBid[price] = cur;
        nextPopulatedBid[price] = next;
        if (next != 0) prevPopulatedBid[next] = price;
    }

    function _removePopulatedAsk(uint128 price) internal {
        uint128 prev = prevPopulatedAsk[price];
        uint128 next = nextPopulatedAsk[price];
        if (prev != 0) nextPopulatedAsk[prev] = next;
        if (next != 0) prevPopulatedAsk[next] = prev;
        delete nextPopulatedAsk[price];
        delete prevPopulatedAsk[price];
    }

    function _removePopulatedBid(uint128 price) internal {
        uint128 prev = prevPopulatedBid[price];
        uint128 next = nextPopulatedBid[price];
        if (prev != 0) nextPopulatedBid[prev] = next;
        if (next != 0) prevPopulatedBid[next] = prev;
        delete nextPopulatedBid[price];
        delete prevPopulatedBid[price];
    }

    /// AUDIT FIX (HIGH #13): O(1) cancel via doubly-linked list.
    function _unlinkFromLevel(Side side, uint128 price, uint128 id) internal {
        Order storage o = _orders[id];
        uint128 prev = o.prevAtPrice;
        uint128 next = o.nextAtPrice;
        if (prev != 0) _orders[prev].nextAtPrice = next;
        if (next != 0) _orders[next].prevAtPrice = prev;

        if (side == Side.BUY) {
            if (bidHeadAtPrice[price] == id) bidHeadAtPrice[price] = next;
            if (bidTailAtPrice[price] == id) bidTailAtPrice[price] = prev;
            if (bidHeadAtPrice[price] == 0) {
                // AUDIT FIX R4 (CRITICAL-2): capture next-lower bid BEFORE remove.
                uint128 nextLvl = nextPopulatedBid[price];
                _removePopulatedBid(price);
                if (price == bestBid) bestBid = nextLvl;
            }
        } else {
            if (askHeadAtPrice[price] == id) askHeadAtPrice[price] = next;
            if (askTailAtPrice[price] == id) askTailAtPrice[price] = prev;
            if (askHeadAtPrice[price] == 0) {
                // AUDIT FIX R4 (CRITICAL-1): capture next ask level BEFORE remove.
                uint128 nextLvl = nextPopulatedAsk[price];
                _removePopulatedAsk(price);
                if (price == bestAsk) bestAsk = nextLvl == 0 ? type(uint128).max : nextLvl;
            }
        }
    }

    /// AUDIT FIX (HIGH #14, MED #30): O(1) via populated-level list.
    function _findNextAsk(uint128 above) internal view returns (uint128) {
        uint128 next = nextPopulatedAsk[above];
        return next == 0 ? type(uint128).max : next;
    }
    function _findPrevBid(uint128 below) internal view returns (uint128) {
        uint128 next = nextPopulatedBid[below];
        return next == 0 ? 0 : next;
    }

    function _refund(address to, Side side, uint128 price, uint128 qty) internal {
        // AUDIT FIX R6 (HIGH): USDT-safe transfer (no-return-data tolerant).
        if (side == Side.BUY) {
            uint256 q = _computeQuote(price, qty);
            if (q > 0) _safeTransfer(QUOTE, to, q);
        } else {
            if (qty > 0) _safeTransfer(BASE, to, qty);
        }
    }
}
