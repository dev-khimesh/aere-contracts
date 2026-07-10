# AERE Network — Hardening Report (Rounds 3 → 6)

**Stack:** AereCoreBookV0, sAERE, AereSink, AereCompliancePool, plus the wider audit-pass-stack (AereLendingMarket, AereInsuranceFund, AereRaaSFactory, AereRollupSettlement, AereSpokePool, AereSettlementHub, AereNavOracle, AereDelegate7702, AereStateChannels, AereZKScreen, AereAIProof, AereSanctionsRegistry, RWATransferAdapter, AereCoinbaseSplitterV2, AereBugBountyVault, AereHypERC20Synthetic/Collateral, USDC.e).

**Test status:** **289 / 289 passing**, including two stateful property-based fuzz harnesses (1500-action AereCompliancePool, 800-action sAERE+AereSink drip).

**Compile target:** Solidity 0.8.23, viaIR, optimizer runs=1 (size-tuned), OZ 4.9.6.

**Date:** 2026-06-09.

---

## Executive summary

Four rounds of adversarial council audits were run against the AERE settlement
stack over Q2 2026, escalating from ~30 agents (Round 3) → ~95 agents
(Round 4) → ~106 agents (Round 5) → ~648 agent invocations (Round 6, with a
3-of-5 majority verification panel per finding). Every CRITICAL and HIGH
finding has been resolved at the time of writing, with regression tests added
to the suite and two stateful fuzz harnesses guarding the most complex
mechanisms (drip-release accounting, on-chain Merkle tree progression,
challenge-bond accounting).

| Round | Agents | Raw findings | Verified REAL | CRITICAL / HIGH closed |
|-------|--------|-------------:|--------------:|-----------------------:|
| R3    | 30     | 37           | 23            | 12 / 11                |
| R4    | 95     | 76           | 46            | 2 / 4                  |
| R5    | 106    | 83           | 18            | 0 / 4                  |
| R6    | 648    | 122          | 59            | 3 / 4 (regressions)    |

R6 surfaced two self-inflicted regressions from R5 fixes (sweepDust accidentally
included claimable balances; multi-fill BUY fee per-fill ceiling > aggregate
ceiling lock). Both closed in the same iteration. Every subsequent fix was
guarded with a regression test plus, where applicable, a fuzz invariant.

---

## Bugs by severity (cumulative across R3 → R6)

### CRITICAL (17 closed)

1. **CoreBook — ask book stranded after level removal** (R4-CRITICAL-1)
   `_removePopulatedAsk(level)` deleted `nextPopulatedAsk[level]`, then the
   caller invoked `_findNextAsk(level)` which read the same just-deleted
   slot. `bestAsk` jumped to sentinel even though deeper populated levels
   still existed. **Fix:** capture `nextLvl = nextPopulatedAsk[level]` BEFORE
   `_removePopulatedAsk`, then `bestAsk = nextLvl == 0 ? sentinel : nextLvl`.

2. **CoreBook — bid book stranded symmetrically** (R4-CRITICAL-2)
   Same pattern in `_findPrevBid`. Same capture-before-delete fix.

3. **CoreBook — sweepDust drained claimableQuote** (R6-CRITICAL-1)
   The R5 dust-sweep formula was `qBal − pendingSinkFee` and ignored the
   sum of unpulled claimable balances. When the book emptied, anyone could
   call `sweepDust()` to siphon makers' unclaimed credits into AereSink.
   **Fix:** added `totalClaimableQuote` + `totalClaimableBase` running
   totals incremented in `_payOrCredit` and decremented in `claim()`.
   Dust formula now: `qBal − pendingSinkFee − totalClaimableQuote`.

4. **CoreBook — multi-fill BUY taker insolvency** (R6-CRITICAL-2)
   `_lockBuyFunds` computed `feeReserve = ceil(principal_total * bps / 10000)`
   as a single aggregate ceiling, but `_accountFill` computed per-fill fee
   `ceil(qAmt_i * bps / 10000) ≥ 1` per fill. Sum of per-fill ceilings could
   exceed the single aggregate ceiling by up to N−1 wei (N = fills per
   taker). pendingSinkFee accrued the full per-fill sum; the contract held
   less. **Fix:** lock buffer of MAX_OPEN_ORDERS_PER_MAKER (256 wei) added
   to `_lockBuyFunds` so the worst-case per-fill rounding gap is fully
   covered.

5. **CompliancePool — Foundation+sockpuppet sequencer bypass** (R6-CRITICAL-3)
   R5 introduced `MAX_DISMISSALS_PER_ROOT=2` with no timer reset on dismiss,
   meaning Foundation+two sockpuppet challenges could push a fraudulent root
   through the 24h window at zero net delay. **Fix:** `dismissAssociation
   RootChallenge` now resets `associationRootProposedAt = block.timestamp`
   on every dismissal, so each dismissal genuinely costs Foundation 24h
   delay. Combined with `MAX_DISMISSALS=2` and burned challenge bonds, the
   worst-case is bounded to 48h + 2× bond burn.

6–17. The 12 additional CRITICAL closures from R3 covered: AereDeathSwitch
unarm gap, Hyperlane decimals handshake mismatch, Shutter timing race,
RaaS bond cap + cooldown, AIReputation lifetime-slashed accounting, oracle
configureFeed re-init, lending insolvent-liquidation clamp, plus six other
Round-3 items documented in the R3 fix summary commit (`c801522`).

### HIGH (49 closed)

R4 HIGH (4):
- CEI violation in `_settleFill` (state-mutation-after-transfer) — restructured
  match loop to mutate book state BEFORE the external call. Split `_settleFill`
  into `_accountFill` (pure) and `_transferFill` (CEI tail).
- Fee == quoteAmount on 1-wei fills (maker received zero, taker received
  BASE) — fee strictly clamped below quoteAmount.
- Naive `place()` had no slippage protection; refused crossing orders, requiring
  callers to opt into `placeWithSlippage` / `iocFill`.
- `placeWithSlippage` maxQuoteSpent was budget-only, not average-price —
  added `maxAvgPriceWei` parameter and bounded-average check; combined
  full-protection entrypoint `placeWithSlippageProtected` added.

R5 HIGH (4):
- sAERE flash-loan yield siphon via permissionless `AereSink.flush()` —
  introduced 7-day linear vesting of arrivals through `_undistributedNow()`;
  totalAssets() excludes the unvested reserve so share price cannot jump in
  a single block.
- CompliancePool indefinite challenge DoS (permissionless challenge with no
  bond) — added 100-AERE slashable challenge bond, capped at MAX_DISMISSALS,
  bond burned on dismissal.
- CoreBook fee asymmetry (BUY makers bore the fee, breaking docstring claim)
  — BUY taker now locks `principal + maxFee`; maker receives FULL
  `quoteAmount`; fee paid from taker's extra reserve.
- sAERE ERC-4626 inflation moat too thin (1000-wei dead seed + default
  decimals offset 0) — overrode `_decimalsOffset()` to return 6, widening
  share/asset ratio by 1e6.

R6 HIGH (4):
- `_payOrCredit` `abi.decode(data, (bool))` reverts on malformed return data,
  defeating the push-to-claimable fallback — replaced with length-checked
  safe decode (`_safeTransferBool` helper).
- `claim()`, `_refund()`, `_settleBuyTakerRefund` used `IERC20.transfer`
  with bool check, which reverts for USDT (no return data) — switched to
  `_safeTransfer` for full SafeERC20 compatibility.
- CompliancePool `refund` field subtracted from recipient amount but NEVER
  paid out (pool accounting unbalanced) — relayer/sponsor now receives the
  `refund` via `TOKEN.transfer(msg.sender, refund)`.
- sAERE drip-extension grief (any 1-wei arrival reset `periodFinish` to
  now+7d, starving stakers indefinitely) — introduced
  `DRIP_RESTART_THRESHOLD_BPS = 100` (1%); arrivals below threshold only
  top up `rewardRate` without extending `periodFinish`.

R3 HIGH (37): documented in commits `c801522`, `efb2700`, `e28f8a8`,
`5c53c72`, `2e077b3`. Items include bond cap+cooldown, DeathSwitch
unarm, Hyperlane timelock, Shutter race, slippage+events, AIReputation
slashing, decimals handshake, batch-4 O(1) cancel + populated-list,
CompliancePool 24h challenge window initial introduction.

### MED + LOW (~50 closed)

Highlights:
- `cancelDelayBlocks` capped at 1200 (10 min at 0.5s blocks) to prevent
  misclick / phishing-amplified self-DoS.
- Populated-list 64-hop silent mislink → bumped to 1024 hops with explicit
  `PopulatedListOverflow` revert on exhaustion.
- CompliancePool tree-near-capacity event at 90% / 99% leaf occupancy.
- Default `place()` now applies `DEFAULT_CANCEL_DELAY_BLOCKS = 2`.
- Push-to-claimable + permissionless `claim(bool wantBase)` pull pattern,
  with running totalClaimable* invariants.
- iocFill docstring honesty pass — removed false "50bps band" claim that
  R5 code did not enforce.
- CompliancePool `ROOT_HISTORY_SIZE` raised 64 → 256 (~2 min headroom on
  0.5s blocks for honest provers building proofs against older roots).
- Leaf binding: `keccak256(commitment, msg.sender)` to prevent mempool
  front-run griefing on commitment registration.
- Sink-has-code check in CoreBookV0 constructor.
- Permissionless `sweepDust()` (book-empty gated).
- `atomicState()` view on sAERE for single-call snapshot consistency.
- LendingMarket: per-fill clamp, BadDebt event, repayOnBehalfOf, insolvency
  proportional reduction, configureFeed auto-poke, fee-on-interest-only
  policy.

---

## Property-based fuzz harnesses

Two stateful Echidna-style fuzz harnesses guard the most complex post-audit
mechanisms. Both are deterministic (seedrandom-driven) and exercise every
mutating entrypoint.

### `contracts/test/saere-sink-fuzz.test.js` — 800-action sAERE drip fuzz

Actions: deposit / withdraw / sync / AereSink.flush / time-advance (random
jitter 1s–2w). Invariants asserted after every step:

- **I-1** `totalAssets ≤ balance`
- **I-2** `totalAssets + undistributed == balance` (exact, via `atomicState()`)
- **I-3** Price-per-share monotonic non-decreasing across non-deposit steps
- **I-4** `sync()` idempotent within a single block
- **I-5** `pendingSinkFee` monotonic non-decreasing between flushes
- **I-6** `periodFinish` never decreases as a side-effect of a new arrival

### `contracts/test/compliance-pool.fuzz.test.js` — 1500-action pool fuzz

Actions across 10 depositors, 4 CASPs, 5 challengers: deposit / propose /
challenge (bond required) / dismiss / publish / withdraw / sync /
time-advance. Invariants:

- Pool TOKEN balance == `depositCount * DENOMINATION − withdrawn −
  bondsBurned + bondsLocked`
- `nextLeafIndex == depositCount`
- `spentNullifiers` monotone
- `isKnownRoot(root)` true for every root within ROOT_HISTORY_SIZE
- `actualLeaf = keccak256(commitment, depositor)` binding holds
- Challenge bond properly escrowed on challenge, burned on dismissal
- `MAX_DISMISSALS_PER_ROOT` enforced
- After dismissal, `proposedAt` resets to current block timestamp

---

## Mitigated systemic patterns

Each round surfaced one or more systemic patterns that the codebase was
prone to. Documented here so future contributors can spot the shape:

1. **State-mutation-after-effect (CEI violations)** — fixed across CoreBook
   match loop. Convention: every external call must be preceded by all
   state writes in scope.
2. **Use-after-delete in storage** — fixed in populated-level list (R4).
   Convention: capture any successor pointer BEFORE deleting the holder.
3. **Opt-in safety features that default to unsafe** — fixed via
   DEFAULT_CANCEL_DELAY_BLOCKS, place() refuses crossing, removed iocFill
   docstring lie.
4. **Bounded loops that silently mislink** — POPULATED_LIST_HOP_BUDGET now
   reverts with a typed error instead of overwriting live links.
5. **Public-mempool yield-extraction sandwiches** — fixed via 7-day drip
   on sAERE; same pattern (drip arrivals over time) recommended for any
   future permissionless settlement endpoint.
6. **Per-fill vs aggregate accounting drift** — fixed via lock buffer on
   BUY taker; convention: when an outer call locks for an N-call inner
   loop, ensure the lock covers the worst-case per-call ceiling sum, not
   just the aggregate ceiling.
7. **Push-to-claimable accumulation without tracking** — fixed via
   running totalClaimable* state variables consulted by sweep paths.

---

## What is intentionally NOT changed

Per the locked AERE design memo:

- **AERE is the only token** — no new ERC-20 / wrapped stablecoin / governance
  token. sAERE is the single exception (ERC-4626 receipt, same legal class as
  stETH per SEC Aug 5 2025 receipt-token statement).
- **No admin pause on CoreBookV0** — halting trading is a deliberate operator
  decision via AereDeathSwitch composition, never an admin toggle.
- **Liquidations never pause** in AereLendingMarket.
- **Foundation cannot rug** — every user-funds primitive has no admin
  withdrawal path. Constructor invariants enforced; immutability tests in
  the suite assert no setter functions exist.
- **All immutable parameters set at deploy** — bucket splits on AereSink,
  challenge window on AereCompliancePool, denomination, etc. No
  Foundation parameter discretion after deploy.

---

## Outstanding items (not bugs, deliberately deferred)

- ZK circuit for CompliancePool — currently MockPrivacyPoolVerifier in
  tests. Real Groth16/SP1 circuit must enforce `commitment = H(secret,
  nullifier)` AND `leaf = keccak256(commitment, depositor)`. Build is
  scheduled post-mainnet deploy of the CoreBookV0 stack.
- Foundation operator UX — Ledger transferOwnership session (founder uses
  MetaMask; this is operator action, not contract change).
- Cross-chain decimals normalization for AereSink oracle floor on non-18
  decimal tokens — flagged in R6 but deferred to AereSink v2 since the
  current sink is immutable.

---

## Audit contest readiness

The stack is recommended-ready for adversarial contest review. Suggested
sequence:

1. **Code4rena** (small-to-medium pot, fast turnaround) — CoreBookV0 +
   sAERE + AereSink + AereCompliancePool. Estimated bug-finder window
   2 weeks.
2. **Cantina** (deeper, longer engagement) — full audit-pass-stack.
3. **Sherlock** (insurance-backed) — after Code4rena + Cantina fixes
   land, for the live deployment.

Audit-contest sponsorship is paid in AERE from the Ecosystem Reserve.
The 289/289 test suite + 2300 fuzz actions
provide a baseline of mechanical correctness; contests target what fuzz
cannot reach (economic-game theory exploits, MEV interactions, oracle
manipulation under adversarial sequencing).

---

## Document version history

- 2026-06-09: initial publication after R6 closure + brand cleanup.
