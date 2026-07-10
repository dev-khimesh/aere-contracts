# Deploy Audit-Pass Stack — Foundation Ops Runbook

Deploy procedure for the post-audit contract stack on AERE Chain 2800.
**This is for the Foundation operator with deployer key access.**

## What gets deployed

| Phase | Contracts | Notes |
|-------|-----------|-------|
| 1     | AereSanctionsRegistry, ChainalysisOracleWrapper, AereTravelRuleHashRegistry, AereForensicEventRegistry | Compliance primitives (AereProof v0). Ownable → owner = deployer until Phase 5. |
| 2     | AereAgent, AERE402Facilitator                                                                     | Agentic settlement. Both immutable bidirectional; CREATE-nonce dance. |
| 3     | AereLendingOracle + 6 AereLendingMarket                                                           | Wave 1 lending. Oracle Ownable. Markets Ownable (per-pair). |
| 4     | AereRaaSFactory                                                                                   | Permissionless rollup registry. Fully immutable post-deploy. |
| 5     | (no deploy — ownership transfers only)                                                            | Foundation Ledger calldata generated for transferOwnership of every Ownable. |

## Prerequisites — env vars

```bash
# Already-deployed core (look up in deployments/critical-relaunch.json + recent stacks):
export AERE_SINK=0x...            # AereSink — fee sink for flywheel
export AERE_FOUNDATION=0x...      # Foundation 2-of-3 Ledger multisig (canonical: 0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3)
export NAV_ORACLE=0x...           # AereNavOracle (Week 3-4 ship)
export USDC_E=0x...               # USDC.e canonical (Week 1.5 ship)

# Chainlink-compatible aggregator addresses (deploy mocks on AERE pointing to
# Foundation-attested feeds OR wait for native Chainlink onboarding):
export AGG_USDC=0x...             # USDC/USD (required)
export AGG_BUIDL=0x...            # optional — skip BUIDL market if missing
export AGG_USDY=0x...
export AGG_OUSG=0x...
export AGG_LBTC=0x...
export AGG_SOLVBTC=0x...
export AGG_PUMPBTC=0x...

# Hyperlane Warp Route synthetic addresses on AERE (deploy these first via
# scripts/stablecoins/deploy-usdce-warp.js pattern, one per asset):
export BUIDL_E=0x...
export USDY_E=0x...
export OUSG_E=0x...
export LBTC_E=0x...
export SOLVBTC_E=0x...
export PUMPBTC_E=0x...

# Deployer signing key (EOA — typically the same one used for Tier 1.x deploys):
export PRIVATE_KEY=0x...
```

## Run

```bash
cd aerenew/contracts
npx hardhat run scripts/deploy-audit-pass-stack.js --network aere
```

Re-runs are idempotent: phases whose output is already in
`deployments/audit-pass-stack-2026-06-07.json` are skipped. To force re-deploy:

```bash
FORCE=1 npx hardhat run scripts/deploy-audit-pass-stack.js --network aere
```

## Outputs

- `deployments/audit-pass-stack-2026-06-07.json` — canonical address registry
- `deployments/audit-pass-stack-LEDGER-CHECKLIST.json` — calldata for Foundation Ledger to sign

## Post-deploy Foundation Ledger checklist

The script produces a JSON array of `transferOwnership(FOUNDATION)` calldata.
For each row:

1. Open the Foundation 2-of-3 Safe / multisig UI.
2. Build a tx with the printed `to` + `data` + `value=0`.
3. Sign with two Ledger signers.
4. Confirm `owner()` view on the target now returns `FOUNDATION`.

**ORDER MATTERS** for these reasons:
- Phase 1-4 deploys are independent and ordered only for log clarity.
- Phase 5 transfers must complete BEFORE the deployer EOA is rotated or
  retired. After transfer, only the Foundation Ledger can configure feeds,
  pause markets, confirm sanctions Merkle roots, etc.

## Wire-up — what NOT to do here

The orchestrator deploys but does NOT:
- Register any rollup with the RaaSFactory (rollupOwners self-register).
- Submit any sanctions Merkle root (Foundation commits via separate cron).
- Configure Hyperlane mailbox routers for the 6 collateral synthetics
  (handled per-asset by the existing `scripts/stablecoins/...` pattern).
- Approve `tradingPair` between collateral and USDC.e in DEX — Wave 1
  lending uses oracle prices, not DEX swaps.
- Top up market liquidity — suppliers do this themselves via `supply()`.

## Smoke test post-deploy

```js
// 1. AereProof
const sanctions = await ethers.getContractAt("AereSanctionsRegistry", state.AereProof.AereSanctionsRegistry);
console.log("sanctions owner:", await sanctions.owner());           // = FOUNDATION

// 2. Agentic
const agent = await ethers.getContractAt("AereAgent", state.Agentic.AereAgent);
console.log("agent facilitator:", await agent.AERE402_FACILITATOR()); // = state.Agentic.AERE402Facilitator

// 3. Lending oracle
const oracle = await ethers.getContractAt("AereLendingOracle", state.Lending.AereLendingOracle);
const usdcFeed = await oracle.feeds(process.env.USDC_E);
console.log("USDC.e feed configured:", usdcFeed.configured, "lastGoodPrice:", usdcFeed.lastGoodPrice);  // should both be non-zero

// 4. RaaS factory
const factory = await ethers.getContractAt("AereRaaSFactory", state.RaaS.AereRaaSFactory);
console.log("RaaS min sink bps:", await factory.MIN_SINK_BPS());     // 1000
console.log("RaaS bond token:", await factory.BOND_TOKEN());          // = WAERE
```

## Estimated gas (chain 2800, 0.5s blocks)

- Phase 1 (4 contracts): ~4M gas
- Phase 2 (2 contracts): ~2.5M gas
- Phase 3 (1 oracle + 6 markets): ~12M gas (6 markets × ~1.8M each)
- Phase 4 (1 factory): ~3M gas
- **Total deploy: ~22M gas** (~11 AERE at 0.5 gwei)

Phase 5 ownership transfers: ~50k gas per contract × 11 contracts = ~550k gas.

## Rollback

All contracts are immutable post-deploy. If a config error is detected
between Phase 4 and Phase 5, the deployer EOA can:
- For Ownable contracts: redeploy a fresh instance (cheap; addresses are not yet registered anywhere).
- For immutable-only contracts (AereAgent, AERE402Facilitator, AereRaaSFactory):
  redeploy ONLY if you haven't published the addresses publicly. Once
  publicised, they cannot be changed — that is the point.

Recovery from a publicised error in immutable params: deploy a v1.1
contract alongside, deprecate v1 in the registry, route consumers to v1.1.
This costs ~1 Foundation governance announcement.
