// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import "./AereCoreBookV0.sol";

/**
 * @title AereCoreBookLens — view-only orderbook reader for AereCoreBookV0
 * @notice Lets a frontend fetch the whole book state in ONE eth_call instead
 *         of hundreds of sequential getter round-trips. Stateless: every
 *         function takes the book address as a parameter, so a single Lens
 *         deployment serves every (base, quote) market.
 *
 *         SAFETY:
 *           - No state, no custody, no admin, no constructor. Pure view
 *             aggregation over AereCoreBookV0's external surface.
 *           - Every walk is bounded (MAX_LEVELS price levels per side,
 *             MAX_ORDERS_PER_LEVEL orders summed per level, MAX_NONCE_SCAN
 *             maker nonces enumerated) so an adversarially deep book cannot
 *             make the eth_call run forever. Caller-supplied limits are
 *             clamped to these caps — never trusted.
 *           - Uses only public getters (getOrder / *HeadAtPrice /
 *             nextPopulated* / bestBid / bestAsk) — no reliance on the book's
 *             internal storage layout, so the Lens keeps working through a
 *             Phase 2 precompile promotion as long as the view ABI holds.
 *
 *         WALKING DIRECTIONS (read from AereCoreBookV0):
 *           - Bids: bestBid is the HIGHEST populated bid; nextPopulatedBid
 *             walks DOWNWARD (toward lower prices); 0 terminates.
 *           - Asks: bestAsk is the LOWEST populated ask (type(uint128).max
 *             sentinel when empty); nextPopulatedAsk walks UPWARD; 0 terminates.
 *           - Within a level: head = {bid,ask}HeadAtPrice[price], FIFO chain
 *             via Order.nextAtPrice; 0 terminates.
 *
 *         ORDER-ID DERIVATION (mirrors AereCoreBookV0._nextOrderId exactly):
 *           _nextOrderId PRE-increments makerNonce, so the nonces actually
 *           consumed by `maker` are 1..makerNonce(maker) inclusive, and
 *             orderId = uint128(uint256(keccak256(abi.encode(maker, nonce)))).
 *           `deriveOrderId` reproduces this; `openOrdersOf` scans it.
 */
contract AereCoreBookLens {

    /* ================================ bounds ================================ */

    /// @notice hard caps so every Lens call is bounded regardless of inputs.
    uint256 public constant MAX_LEVELS = 50;
    uint256 public constant MAX_ORDERS_PER_LEVEL = 200;
    uint256 public constant MAX_NONCE_SCAN = 512;

    uint128 private constant ASK_EMPTY_SENTINEL = type(uint128).max;

    /* ================================ depth ================================= */

    /**
     * @notice Aggregated L2 depth snapshot: populated price levels from best
     *         outward, with order quantities summed per level.
     * @param book      the AereCoreBookV0 market to read.
     * @param maxLevels max levels PER SIDE to return (clamped to MAX_LEVELS).
     * @return bidPrices descending from bestBid; parallel to bidQtys.
     * @return bidQtys   total base quantity resting at each bid level.
     * @return askPrices ascending from bestAsk; parallel to askQtys.
     * @return askQtys   total base quantity resting at each ask level.
     * @dev Levels with more than MAX_ORDERS_PER_LEVEL resting orders report
     *      the sum of the first MAX_ORDERS_PER_LEVEL orders (FIFO) — bounded
     *      output, never a revert.
     */
    function depth(AereCoreBookV0 book, uint256 maxLevels)
        external
        view
        returns (
            uint128[] memory bidPrices,
            uint256[] memory bidQtys,
            uint128[] memory askPrices,
            uint256[] memory askQtys
        )
    {
        if (maxLevels > MAX_LEVELS) maxLevels = MAX_LEVELS;
        (bidPrices, bidQtys) = _walkBids(book, maxLevels);
        (askPrices, askQtys) = _walkAsks(book, maxLevels);
    }

    /// @dev bestBid (highest) → nextPopulatedBid walks downward; 0 = end.
    function _walkBids(AereCoreBookV0 book, uint256 maxLevels)
        internal
        view
        returns (uint128[] memory prices, uint256[] memory qtys)
    {
        uint128[] memory p = new uint128[](maxLevels);
        uint256[] memory q = new uint256[](maxLevels);
        uint256 n = 0;
        uint128 level = book.bestBid();
        while (level != 0 && n < maxLevels) {
            uint256 levelQty = _levelQty(book, book.bidHeadAtPrice(level));
            if (levelQty > 0) {
                p[n] = level;
                q[n] = levelQty;
                unchecked { n++; }
            }
            level = book.nextPopulatedBid(level);
        }
        (prices, qtys) = _trimLevels(p, q, n);
    }

    /// @dev bestAsk (lowest, uint128-max sentinel when empty) →
    ///      nextPopulatedAsk walks upward; 0 = end.
    function _walkAsks(AereCoreBookV0 book, uint256 maxLevels)
        internal
        view
        returns (uint128[] memory prices, uint256[] memory qtys)
    {
        uint128[] memory p = new uint128[](maxLevels);
        uint256[] memory q = new uint256[](maxLevels);
        uint256 n = 0;
        uint128 level = book.bestAsk();
        while (level != 0 && level != ASK_EMPTY_SENTINEL && n < maxLevels) {
            uint256 levelQty = _levelQty(book, book.askHeadAtPrice(level));
            if (levelQty > 0) {
                p[n] = level;
                q[n] = levelQty;
                unchecked { n++; }
            }
            level = book.nextPopulatedAsk(level);
        }
        (prices, qtys) = _trimLevels(p, q, n);
    }

    /// @dev Sum order quantities along the FIFO chain at one price level,
    ///      bounded by MAX_ORDERS_PER_LEVEL so a stuffed level cannot make
    ///      the call unbounded.
    function _levelQty(AereCoreBookV0 book, uint128 head) internal view returns (uint256 qty) {
        uint128 cur = head;
        uint256 walked = 0;
        while (cur != 0 && walked < MAX_ORDERS_PER_LEVEL) {
            AereCoreBookV0.Order memory o = book.getOrder(cur);
            if (!o.exists) break; // defensive: dangling pointer, stop the chain
            qty += uint256(o.quantity);
            cur = o.nextAtPrice;
            unchecked { walked++; }
        }
    }

    function _trimLevels(uint128[] memory p, uint256[] memory q, uint256 n)
        internal
        pure
        returns (uint128[] memory prices, uint256[] memory qtys)
    {
        prices = new uint128[](n);
        qtys = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            prices[i] = p[i];
            qtys[i] = q[i];
        }
    }

    /* ============================= open orders ============================== */

    /// @dev parallel-array buffer keeps openOrdersOf under the stack limit.
    struct OpenOrdersBuf {
        uint128[] ids;
        uint128[] prices;
        uint128[] quantities;
        uint8[] sides;
        uint64[] placedAtBlocks;
        uint16[] cancelDelays;
    }

    /**
     * @notice Enumerate a maker's OPEN (resting) orders by re-deriving order
     *         ids from the maker-nonce sequence and filtering on exists.
     * @param book    the AereCoreBookV0 market to read.
     * @param maker   whose orders to enumerate.
     * @param maxScan max nonces to scan (clamped to MAX_NONCE_SCAN). Nonces
     *                are scanned FROM THE START (1..min(makerNonce, maxScan));
     *                makers past 512 lifetime orders need client-side
     *                derivation via deriveOrderId for the tail.
     * @return orderIds          ids of orders where exists == true.
     * @return prices            parallel: limit price (PRICE_SCALE units).
     * @return quantities        parallel: UNFILLED base quantity remaining.
     * @return sides             parallel: 0 = BUY, 1 = SELL.
     * @return placedAtBlocks    parallel: block the order was enqueued at.
     * @return cancelDelayBlocks parallel: per-order cancel-delay opt-in.
     */
    function openOrdersOf(AereCoreBookV0 book, address maker, uint256 maxScan)
        external
        view
        returns (
            uint128[] memory orderIds,
            uint128[] memory prices,
            uint128[] memory quantities,
            uint8[] memory sides,
            uint64[] memory placedAtBlocks,
            uint16[] memory cancelDelayBlocks
        )
    {
        if (maxScan > MAX_NONCE_SCAN) maxScan = MAX_NONCE_SCAN;
        uint256 nonceCount = uint256(book.makerNonce(maker));
        uint256 scan = nonceCount < maxScan ? nonceCount : maxScan;

        OpenOrdersBuf memory buf = OpenOrdersBuf({
            ids: new uint128[](scan),
            prices: new uint128[](scan),
            quantities: new uint128[](scan),
            sides: new uint8[](scan),
            placedAtBlocks: new uint64[](scan),
            cancelDelays: new uint16[](scan)
        });

        uint256 found = 0;
        // _nextOrderId pre-increments, so consumed nonces are 1..makerNonce.
        for (uint256 n = 1; n <= scan; n++) {
            uint128 id = deriveOrderId(maker, uint128(n));
            AereCoreBookV0.Order memory o = book.getOrder(id);
            // o.maker check guards the (astronomically unlikely) uint128
            // truncation collision with another maker's order id.
            if (!o.exists || o.maker != maker) continue;
            buf.ids[found] = id;
            buf.prices[found] = o.price;
            buf.quantities[found] = o.quantity;
            buf.sides[found] = uint8(o.side);
            buf.placedAtBlocks[found] = o.placedAtBlock;
            buf.cancelDelays[found] = o.cancelDelayBlocks;
            unchecked { found++; }
        }

        orderIds = new uint128[](found);
        prices = new uint128[](found);
        quantities = new uint128[](found);
        sides = new uint8[](found);
        placedAtBlocks = new uint64[](found);
        cancelDelayBlocks = new uint16[](found);
        for (uint256 i = 0; i < found; i++) {
            orderIds[i] = buf.ids[i];
            prices[i] = buf.prices[i];
            quantities[i] = buf.quantities[i];
            sides[i] = buf.sides[i];
            placedAtBlocks[i] = buf.placedAtBlocks[i];
            cancelDelayBlocks[i] = buf.cancelDelays[i];
        }
    }

    /// @notice Exact mirror of AereCoreBookV0._nextOrderId's derivation.
    ///         NOTE: valid nonces start at 1 (the book pre-increments).
    function deriveOrderId(address maker, uint128 nonce) public pure returns (uint128) {
        return uint128(uint256(keccak256(abi.encode(maker, nonce))));
    }

    /* ============================== market info ============================= */

    /**
     * @notice One-shot market metadata + top-of-book.
     * @return base          BASE token address.
     * @return quote         QUOTE token address.
     * @return sink          AereSink fee destination.
     * @return priceTick     price increment (PRICE_SCALE units).
     * @return lotSize       quantity increment (base smallest units).
     * @return takerFeeBps   taker fee in basis points.
     * @return bestBidPrice  highest bid; 0 when no bids.
     * @return bestAskPrice  lowest ask; type(uint128).max when no asks.
     * @return pendingSinkFee taker fees accrued, awaiting flushFees().
     */
    function marketInfo(AereCoreBookV0 book)
        external
        view
        returns (
            address base,
            address quote,
            address sink,
            uint256 priceTick,
            uint256 lotSize,
            uint16 takerFeeBps,
            uint128 bestBidPrice,
            uint128 bestAskPrice,
            uint256 pendingSinkFee
        )
    {
        base = address(book.BASE());
        quote = address(book.QUOTE());
        sink = book.SINK();
        priceTick = book.PRICE_TICK();
        lotSize = book.LOT_SIZE();
        takerFeeBps = book.TAKER_FEE_BPS();
        bestBidPrice = book.bestBid();
        bestAskPrice = book.bestAsk();
        pendingSinkFee = book.pendingSinkFee();
    }

    /// @notice Pull-pattern credits awaiting claim(bool) for `who`.
    function claimableOf(AereCoreBookV0 book, address who)
        external
        view
        returns (uint256 claimableBase, uint256 claimableQuote)
    {
        claimableBase = book.claimableBase(who);
        claimableQuote = book.claimableQuote(who);
    }
}
