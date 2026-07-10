// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

/**
 * @title AereCoreBookLensV0 — read-only aggregation lens for AereCoreBookV0
 * @notice Pure-view helper that the trade UI polls. It NEVER mutates state and
 *         holds no funds — it only walks the public storage surface of one
 *         AereCoreBookV0 market and aggregates it into UI-friendly arrays:
 *
 *           - depth(maxLevels)   → price-aggregated bid/ask ladders
 *           - openOrdersOf(who)  → live orders for a maker (derived from
 *                                  makerNonce, see _orderId)
 *           - marketInfo()       → all immutables + best prices in ONE call
 *
 *         Deployed per market alongside the book (the book address is
 *         immutable here). Safe to deploy permissionlessly — it cannot affect
 *         the book in any way.
 *
 *         BOUNDS: view calls still execute inside the node's eth_call gas cap,
 *         so every walk is bounded (MAX_ORDERS_PER_LEVEL_SCAN per level,
 *         maxLevels levels, and openOrdersOf stops as soon as it has found
 *         openOrderCount entries — worst case it scans the maker's full nonce
 *         history, for which openOrdersOfRange is the paginated escape hatch).
 */
interface IAereCoreBookV0 {
    /// Mirror of AereCoreBookV0.Order — enum Side decodes as uint8 in the ABI.
    struct Order {
        address maker;
        uint128 price;
        uint128 quantity;
        uint64  placedAt;
        uint64  placedAtBlock;
        uint8   side;
        bool    exists;
        uint16  cancelDelayBlocks;
        uint128 nextAtPrice;
        uint128 prevAtPrice;
    }

    function bestBid() external view returns (uint128);
    function bestAsk() external view returns (uint128);
    function bidHeadAtPrice(uint128 price) external view returns (uint128);
    function askHeadAtPrice(uint128 price) external view returns (uint128);
    function nextPopulatedAsk(uint128 price) external view returns (uint128);
    function nextPopulatedBid(uint128 price) external view returns (uint128);
    function getOrder(uint128 id) external view returns (Order memory);
    function makerNonce(address maker) external view returns (uint128);
    function openOrderCount(address maker) external view returns (uint256);
    function claimableQuote(address who) external view returns (uint256);
    function claimableBase(address who) external view returns (uint256);
    function pendingSinkFee() external view returns (uint256);
    function BASE() external view returns (address);
    function QUOTE() external view returns (address);
    function SINK() external view returns (address);
    function PRICE_TICK() external view returns (uint256);
    function LOT_SIZE() external view returns (uint256);
    function TAKER_FEE_BPS() external view returns (uint16);
    function QUOTE_DECIMALS_FACTOR() external view returns (uint256);
    function BASE_DECIMALS_FACTOR() external view returns (uint256);
}

contract AereCoreBookLensV0 {

    /* ================================ types ================================ */

    struct OpenOrder {
        uint128 orderId;
        uint8   side;             // 0 = BUY, 1 = SELL
        uint128 price;            // PRICE_SCALE (1e18) convention
        uint128 quantity;         // unfilled, base smallest units
        uint64  placedAtBlock;
        uint16  cancelDelayBlocks;
    }

    struct MarketInfo {
        address base;
        address quote;
        address sink;
        uint256 priceTick;
        uint256 lotSize;
        uint16  takerFeeBps;
        uint256 quoteDecimalsFactor;
        uint256 baseDecimalsFactor;
        uint128 bestBid;          // 0 sentinel when empty
        uint128 bestAsk;          // type(uint128).max sentinel when empty
        uint256 pendingSinkFee;
    }

    /* ================================ config ================================ */

    IAereCoreBookV0 public immutable BOOK;

    uint128 internal constant ASK_EMPTY = type(uint128).max;
    /// Per-level FIFO walk bound. MAX_OPEN_ORDERS_PER_MAKER on the book is
    /// 256, so 512 comfortably covers any realistic level without letting an
    /// adversarial level blow the eth_call gas cap.
    uint256 public constant MAX_ORDERS_PER_LEVEL_SCAN = 512;

    constructor(IAereCoreBookV0 book) {
        require(address(book) != address(0), "zero-book");
        BOOK = book;
    }

    /* ================================ views ================================ */

    /// @notice All market immutables + live best prices in a single eth_call.
    function marketInfo() external view returns (MarketInfo memory mi) {
        mi = MarketInfo({
            base: BOOK.BASE(),
            quote: BOOK.QUOTE(),
            sink: BOOK.SINK(),
            priceTick: BOOK.PRICE_TICK(),
            lotSize: BOOK.LOT_SIZE(),
            takerFeeBps: BOOK.TAKER_FEE_BPS(),
            quoteDecimalsFactor: BOOK.QUOTE_DECIMALS_FACTOR(),
            baseDecimalsFactor: BOOK.BASE_DECIMALS_FACTOR(),
            bestBid: BOOK.bestBid(),
            bestAsk: BOOK.bestAsk(),
            pendingSinkFee: BOOK.pendingSinkFee()
        });
    }

    /**
     * @notice Price-aggregated order-book ladders, best-first on both sides.
     * @param maxLevels  Max price levels per side (UI typically asks 12-25).
     * @return bidPrices best-bid-first prices (PRICE_SCALE convention)
     * @return bidSizes  total base quantity resting at each bid level
     * @return askPrices best-ask-first prices
     * @return askSizes  total base quantity resting at each ask level
     */
    function depth(uint256 maxLevels)
        external view
        returns (
            uint128[] memory bidPrices, uint256[] memory bidSizes,
            uint128[] memory askPrices, uint256[] memory askSizes
        )
    {
        (bidPrices, bidSizes) = _ladder(false, maxLevels);
        (askPrices, askSizes) = _ladder(true, maxLevels);
    }

    /**
     * @notice Live (resting, unfilled) orders for `maker`, newest-first.
     * @dev orderId = uint128(keccak256(abi.encode(maker, nonce))) — mirrors
     *      AereCoreBookV0._nextOrderId. We scan nonces newest→oldest and stop
     *      once openOrderCount entries have been found, so the typical cost is
     *      proportional to how recently the maker's open orders were placed.
     */
    function openOrdersOf(address maker) external view returns (OpenOrder[] memory orders) {
        uint128 maxNonce = BOOK.makerNonce(maker);
        return _scanOpenOrders(maker, maxNonce, 1, BOOK.openOrderCount(maker));
    }

    /// @notice Paginated variant for makers with very deep nonce history.
    ///         Scans nonces [fromNonce..toNonce] newest-first (inclusive).
    function openOrdersOfRange(address maker, uint128 fromNonce, uint128 toNonce)
        external view returns (OpenOrder[] memory orders)
    {
        require(fromNonce >= 1 && fromNonce <= toNonce, "bad-range");
        uint128 maxNonce = BOOK.makerNonce(maker);
        if (toNonce > maxNonce) toNonce = maxNonce;
        if (toNonce == 0) return new OpenOrder[](0);
        uint256 cap = BOOK.openOrderCount(maker);
        return _scanOpenOrders(maker, toNonce, fromNonce, cap);
    }

    /// @notice Claimable push-credit balances for `who` (failed-transfer pulls).
    function claimableOf(address who) external view returns (uint256 quoteAmt, uint256 baseAmt) {
        quoteAmt = BOOK.claimableQuote(who);
        baseAmt = BOOK.claimableBase(who);
    }

    /* ================================ internal =============================== */

    function _ladder(bool isAsk, uint256 maxLevels)
        internal view returns (uint128[] memory prices, uint256[] memory sizes)
    {
        uint128[] memory tp = new uint128[](maxLevels);
        uint256[] memory ts = new uint256[](maxLevels);
        uint256 n;
        uint128 lvl = isAsk ? BOOK.bestAsk() : BOOK.bestBid();
        bool done = isAsk ? (lvl == ASK_EMPTY || lvl == 0) : (lvl == 0);
        while (!done && n < maxLevels) {
            uint256 size = _levelSize(lvl, isAsk);
            if (size > 0) { tp[n] = lvl; ts[n] = size; n++; }
            lvl = isAsk ? BOOK.nextPopulatedAsk(lvl) : BOOK.nextPopulatedBid(lvl);
            done = lvl == 0;
        }
        prices = new uint128[](n);
        sizes = new uint256[](n);
        for (uint256 i; i < n; i++) { prices[i] = tp[i]; sizes[i] = ts[i]; }
    }

    function _levelSize(uint128 price, bool isAsk) internal view returns (uint256 size) {
        uint128 id = isAsk ? BOOK.askHeadAtPrice(price) : BOOK.bidHeadAtPrice(price);
        uint256 hops;
        while (id != 0 && hops < MAX_ORDERS_PER_LEVEL_SCAN) {
            IAereCoreBookV0.Order memory o = BOOK.getOrder(id);
            size += o.quantity;
            id = o.nextAtPrice;
            unchecked { hops++; }
        }
    }

    function _scanOpenOrders(address maker, uint128 fromHi, uint128 toLo, uint256 cap)
        internal view returns (OpenOrder[] memory orders)
    {
        orders = new OpenOrder[](cap);
        if (cap == 0 || fromHi == 0) {
            assembly { mstore(orders, 0) }
            return orders;
        }
        uint256 k;
        for (uint128 nonce = fromHi; nonce >= toLo && k < cap; nonce--) {
            uint128 id = _orderId(maker, nonce);
            IAereCoreBookV0.Order memory o = BOOK.getOrder(id);
            if (o.exists && o.maker == maker) {
                orders[k++] = OpenOrder({
                    orderId: id,
                    side: o.side,
                    price: o.price,
                    quantity: o.quantity,
                    placedAtBlock: o.placedAtBlock,
                    cancelDelayBlocks: o.cancelDelayBlocks
                });
            }
            if (nonce == toLo) break; // avoid uint underflow at nonce 1
        }
        // shrink in place if the range covered fewer than `cap` open orders
        assembly { mstore(orders, k) }
    }

    /// @dev mirrors AereCoreBookV0._nextOrderId derivation.
    function _orderId(address maker, uint128 nonce) internal pure returns (uint128) {
        return uint128(uint256(keccak256(abi.encode(maker, nonce))));
    }
}
