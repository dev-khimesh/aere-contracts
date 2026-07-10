# AERE Settlement Stack — Mechanics Reference

A developer-facing reference for the R5/R6-hardened settlement contracts.
Companion to `HARDENING_REPORT.md` (the audit history) and the source
contracts under `contracts/contracts/`.

---

## 1. AereCoreBookV0 — native CLOB

Single-market central limit order book. Price-time priority, taker fees
routed to AereSink.

### Entrypoints by use case

| Caller intent | Use | Behaviour |
|---|---|---|
| Post a resting limit order, no crossing expected | `place(side, price, qty, GTC)` | Refuses if order would cross. Applies `DEFAULT_CANCEL_DELAY_BLOCKS = 2` to prevent same-block cancel/fill races. |
| Post a resting order with custom cancel delay | `placeProtected(side, price, qty, tif, cancelDelayBlocks)` | Same as `place` but caller-specified delay (capped at `MAX_CANCEL_DELAY_BLOCKS = 1200`). Refuses crossing. |
| Sweep against the book | `iocFill(side, worstPrice, qty)` | IOC sweep capped at `worstPrice`. **No avg-price protection.** Use `placeWithSlippage*` for surgical sandwich resistance. |
| Cross with explicit slippage | `placeWithSlippage(side, price, qty, tif, minBaseFilled, maxQuoteSpent, maxAvgPriceWei)` | Real per-fill avg-price band. `maxAvgPriceWei` is the inclusive limit on `quoteSpent / filled`. |
| Cross with slippage + cancel delay | `placeWithSlippageProtected(... , cancelDelayBlocks, maxAvgPriceWei)` | Full protection. |
| Cancel a resting order | `cancel(orderId)` | Reverts with `CancelTooEarly` until `block.number ≥ placedAtBlock + cancelDelayBlocks`. |
| Pull failed-transfer credit | `claim(wantBase)` | After a maker's transfer reverted (USDC blacklist, ERC-777 hook), the contract credits `claimableQuote` / `claimableBase`. `claim` pulls them. |
| Flush accrued fees to AereSink | `flushFees()` | Permissionless; transfers `pendingSinkFee` of QUOTE through `AereSink.flush(QUOTE, amount)`. |
| Sweep rounding dust to AereSink | `sweepDust()` | Permissionless; **only succeeds when book is fully empty** (no resting orders). Subtracts `pendingSinkFee + totalClaimableQuote` from balance, forwards the remainder. |

### BUY taker lock semantics (R5 HIGH-3 + R6 CRITICAL-2)

A BUY taker locks `principal + maxFee + 256-wei buffer`:

```
principal      = _computeQuote(price, quantity)         // price × qty × QUOTE_FACTOR / (PRICE_SCALE × BASE_FACTOR)
feeReserve     = ceil(principal × TAKER_FEE_BPS / 10000)
lockedQuote    = principal + feeReserve + MAX_OPEN_ORDERS_PER_MAKER  // 256-wei buffer absorbs per-fill ceiling overhead
```

At end of match, the unified refund returns:

```
refund = lockedQuote − quoteSpentOnFills − takerFeePaid − escrowedForGTC
```

where `escrowedForGTC = _computeQuote(price, remaining)` only for GTC
remainders (IOC remainders are fully refunded).

Makers receive the **full quoteAmount** per fill (no fee skim). Fee comes
from the taker's pre-locked reserve.

### SELL taker

Locks `quantity` BASE. Receives `quoteAmount − fee` QUOTE per fill from
the resting BUY maker's escrow.

### Push-to-claimable + pull pattern (R5 MED-8 + R6 CRITICAL-1)

When a token `transfer` reverts mid-loop (blacklisted recipient, hook
revert), `_payOrCredit` credits the recipient's `claimable*` mapping and
emits `ClaimableCredited`. The recipient pulls via `claim(wantBase)`.

Running totals `totalClaimableQuote` / `totalClaimableBase` are
incremented on credit and decremented on claim, so `sweepDust` can
correctly exclude them from the dust formula.

### Slippage entrypoint selection

| Risk profile | Recommended |
|---|---|
| Pure rest GTC, never crosses | `place()` |
| MM that requires custom cancel delay | `placeProtected()` |
| Naive sweep, willing to pay up to `worstPrice` | `iocFill()` (no avg-price band) |
| Bot with explicit average-price budget | `placeWithSlippage()` |
| Institution requiring full protection | `placeWithSlippageProtected()` |

SDK helper `recommendedSlippage(side, limitPrice, qty, bpsBand)` returns
ready-to-use `(minBaseFilled, maxQuoteSpent, maxAvgPriceWei)` values from
a single bps band.

---

## 2. sAERE — staking receipt with 7-day drip vesting

ERC-4626 receipt for WAERE. Yield arrives by raw transfer from AereSink
and vests linearly over `DRIP_DURATION = 7 days`.

### Drip mechanics

State:
- `rewardRate` — wei per second currently vesting
- `periodFinish` — Unix timestamp when the current drip ends
- `lastObservedBalance` — cached balance from the last sync

```
_undistributedNow():
  if (block.timestamp ≥ periodFinish) return 0
  remaining = periodFinish − block.timestamp
  return rewardRate × remaining

totalAssets():
  balance = WAERE.balanceOf(this)
  return max(0, balance − _undistributedNow())
```

`totalAssets` excludes the unvested reserve so share price cannot jump in
a single block when a flush arrives. The flash-loan sandwich (deposit →
flush → redeem) extracts zero.

### sync()

Permissionless. Auto-pinged by `AereSink` after every staker forward;
also embedded in `_deposit` / `_withdraw` hooks.

```
sync():
  bal = WAERE.balanceOf(this)
  if bal > lastObservedBalance:
    arrivals = bal − lastObservedBalance
    undistrib = _undistributedNow()
    threshold = undistrib × DRIP_RESTART_THRESHOLD_BPS / 10000  // 1%
    if undistrib == 0 OR arrivals ≥ threshold:
      // Fresh schedule
      newReserve = undistrib + arrivals
      rewardRate = newReserve / DRIP_DURATION
      periodFinish = now + DRIP_DURATION
    else:
      // Tiny arrival — keep periodFinish, only bump rate
      remaining = periodFinish − now
      newReserve = undistrib + arrivals
      rewardRate = newReserve / remaining
  lastObservedBalance = bal
```

The 1% threshold (R6 HIGH fix) prevents 1-wei-per-block griefers from
permanently resetting `periodFinish` to extend vesting indefinitely.

### atomicState() — single-call snapshot

Returns `(balance, totalAssets, undistributed, totalSupply, rewardRate,
periodFinish, lastObservedBalance)` in one `eth_call`. Use this for
dashboards / fuzz harnesses to avoid cross-block drift between separate
RPC reads.

### Inflation moat (R5 HIGH-4)

`_decimalsOffset()` overridden to return 6, widening the share/asset
ratio by `1e6` over the OZ default. Combined with the 1000-wei dead seed
to `0xdEaD`, an inflation attacker would need to spend `~1e6 × asset`
to gain a single wei of share manipulation.

---

## 3. AereSink — immutable 3-bucket revenue router

Single entry point for protocol revenue. Each `flush(token, amount)` is
split immutably:

```
toBurn       = amount × BURN_BPS    / 10_000
toBuyback    = amount × BUYBACK_BPS / 10_000
toStakers    = amount − toBurn − toBuyback  // last bucket absorbs rounding
```

- BURN bucket → `BURN_VAULT` (extra burn on top of AereFeeBurnVault).
- BUYBACK bucket → swap to AERE via DEX router, then to BURN_VAULT (merged).
- STAKER bucket → raw transfer to `SAERE_VAULT`, then `_pingSaere()` to
  trigger `sAERE.sync()` immediately.

The sink has **no owner, no setter, no upgrade proxy**. Bucket bps are
constructor immutables; sum must equal 10000 (constructor reverts otherwise).

For non-AERE input tokens, the BUYBACK + BURN portion is bundled into a
single swap. Oracle-floor (`_computeOracleFloor`) computes the
amountOutMin from `ORACLE.getPrice()` so the swap is sandwich-resistant
independent of DEX pool state.

If a swap reverts (no liquidity, slippage), the residual stays in the
sink as dust and `sweepDust(token)` (permissionless) re-flushes through
the same buckets when conditions clear.

---

## 4. AereCompliancePool — Privacy Pools + Travel Rule

zk-mixer with association-set proofs. Construction follows the Privacy
Pools paper (Buterin, Illum, Nadler, Schar, Soleimani — eprint 2023/1366).

### Deposit lifecycle

```
deposit(commitment, travelRuleHash, complianceProvider, travelRuleUri):
  require(isComplianceProvider[complianceProvider])
  require(commitment ≠ 0 ∧ commitment ≠ ZERO_VALUE)         // R5 LOW
  actualLeaf = keccak256(commitment, msg.sender)            // R5 MED-11 leaf binding
  require(!commitmentSeen[actualLeaf])
  TOKEN.transferFrom(msg.sender, this, DENOMINATION)
  leafIndex = _insert(actualLeaf)                           // on-chain Merkle insertion
  emit Deposited(depositId, msg.sender, commitment, travelRuleHash, complianceProvider, uri, leafIndex, newRoot)
```

The leaf is bound to the depositor address, so a mempool-front-runner
with the same commitment but a different sender inserts a different leaf
— the victim's deposit still succeeds.

### Association root lifecycle (R5 HIGH-2 + R6 CRITICAL-3)

```
proposeAssociationRoot(root)            [onlyFoundation]
  ↓ 24h challenge window
challengeAssociationRoot(root, reason)  [anyone, requires CHALLENGE_BOND = 100 AERE]
  ↓
dismissAssociationRootChallenge(root)   [onlyFoundation, burns bond, RESETS proposedAt]
  ↑ ≤ MAX_DISMISSALS_PER_ROOT = 2
  ↓ 24h window again
publishAssociationRoot(root)            [permissionless, after window + no active challenge]
```

Each dismissal:
- Burns the challenger's `CHALLENGE_BOND` to `0xdEaD`
- Resets `associationRootProposedAt = block.timestamp` (R6 fix — Foundation
  must wait the full 24h again)
- Increments `associationRootDismissCount[root]`
- After `MAX_DISMISSALS = 2`, no new challenges accepted

Worst-case Foundation+sockpuppet attack bounded to 48h + 2×100 AERE burn.

### Withdraw

```
withdraw(proof, depositRoot, associationRoot, nullifierHash, recipient,
         feeRecipient, fee, refund):
  require(!spentNullifiers[nullifierHash])
  require(associationRootPublishedAt[associationRoot] ≠ 0)
  require(isKnownRoot(depositRoot))                         // last 256 on-chain roots
  require(fee + refund ≤ DENOMINATION)
  require(VERIFIER.verify(proof, [POOL_ID, depositRoot, associationRoot, nullifierHash,
                                   recipient, feeRecipient, refund, fee]))
  spentNullifiers[nullifierHash] = true
  TOKEN.transfer(recipient, DENOMINATION − fee − refund)
  TOKEN.transfer(feeRecipient, fee)
  TOKEN.transfer(msg.sender, refund)                        // R6 HIGH gas-reimbursement
```

The `refund` is paid to `msg.sender` as a gas-reimbursement kickback
(standard zk-mixer relayer pattern). Pool accounting balanced.

### Merkle tree

- **Depth:** 20 (1,048,576 leaves per pool)
- **Hash:** keccak256 (no trusted setup, cheap on EVM)
- **History:** 256 roots cached (`ROOT_HISTORY_SIZE`); a withdrawal can use
  any root within the recent window (~2 min at 0.5s blocks)
- **TreeNearCapacity** event emitted at 90% and 99% leaf occupancy

---

## 5. Wave-1 collateral integration

`AereLendingMarket` (per pair: BUIDL→USDC.e, USDY→USDC.e, OUSG→USDC.e,
LBTC→USDC.e, SolvBTC→USDC.e, pumpBTC→USDC.e) uses scaled-principal
accounting with global accrual indices. Single-market isolation prevents
cross-pair contagion.

- `borrowIndex` / `supplyIndex` accrue per second
- Suppliers receive `(1 − BORROW_FEE_BPS)` of interest; fee accumulates
  as `pendingSinkFee` (DEBT_TOKEN units), flushed to AereSink via
  `flushSinkFee()`
- Insolvent liquidations clamp `pay` proportionally and emit `BadDebt`
  for `AereInsuranceFund` to optionally cover

---

## 6. AereStateChannels — Lightning-EVM bidirectional channels

Single-contract design. EIP-712 signed off-chain state, 24h challenge
window for unilateral close, HTLC settle/refund.

States advance via `applyState` with both signatures; either party can
unilaterally close with the latest signed state.

---

## 7. Cross-cutting safety invariants

All R3+R4+R5+R6 hardening preserves:

1. **Foundation cannot rug.** No admin withdrawal on any user-funds primitive.
2. **All bucket splits / windows / denominations immutable.**
3. **Liquidations never pause.**
4. **AERE is the only token** (sAERE is the ERC-4626 receipt exception per
   SEC Aug 5 2025 statement; no other ERC-20 / governance token).
5. **No-Ledger workflow** — Foundation operates via MetaMask, no Ledger
   dependency.
6. **CEI ordering** in match loops, drip, and claim paths.
7. **Push-to-claimable** as fallback for blacklisted/hook-reverting tokens.

---

## 8. SDK reference

Typed clients in `@aere/sdk-js`:

```ts
import {
  AereCoreBookClient,
  SAereClient,
  AereSinkClient,
  AereCompliancePoolClient,
} from '@aere/sdk-js'

// Read sAERE atomic state — no cross-block drift
const s = await saere.readAtomicState()
console.log(s.totalAssetsWei, s.undistributedWei, s.periodFinish)

// Submit a sandwich-protected BUY on AereCoreBookV0
const params = corebook.recommendedSlippage(0, limitPrice, qty, 50 /*bps*/)
const data = corebook.encodePlaceWithSlippage(0, limitPrice, qty, 1 /*IOC*/,
  params.minBaseFilled, params.maxQuoteSpent, params.maxAvgPriceWei)
```

See `sdk-js/src/{corebook,saere,sink,compliance,...}/` for full client APIs.

---

## Document version history

- 2026-06-09: initial publication after R6 closure.
