# sAERE Receipt-Token Classification Memo

**Issuer:** AERE Foundation (domiciled in Seychelles)
**Drafted:** 2026-06-07
**Locked commit:** *(set on publication)*
**On-chain hash anchor:** *(keccak256 of this file emitted via 0-value tx to 0x…dead, selector `SAERE`)*

> **NOTHING IN THIS DOCUMENT IS LEGAL ADVICE.** This is a self-memo
> applying publicly available US and EU regulatory guidance to the
> sAERE contract as deployed. Counterparties should obtain independent
> counsel.

---

## 1. Plain-English summary

sAERE is the receipt token a depositor receives when depositing WAERE
into the immutable `sAERE.sol` contract. sAERE is **not a new token in the
sense of a wrapped stablecoin, governance token, or yield-bearing
synthetic asset**. It is the on-chain evidence of the depositor's claim
on the underlying WAERE position. The conversion ratio between sAERE
shares and WAERE assets is determined entirely by

```
totalAssets / totalShares
```

and drifts upward as the `AereSink` contract routes protocol revenue
into the vault by raw `transfer()`. sAERE holders do not earn a
"promised APY". They hold a share of a deterministic pool that grows
with protocol fee throughput.

The classification we apply: **sAERE is a receipt token, not a
security.** This memo explains why.

## 2. Applicable guidance

This memo applies the following sources, all public:

1. **SEC Division of Corporation Finance, Statement on Liquid Staking
   Activities, August 5 2025.** Lists three conditions under which a
   liquid staking provider's receipt token does not implicate the
   Howey investment-contract test:
   1. The receipt token "merely evidences" deposited crypto.
   2. The provider does not exercise discretion over whether, when, or
      how much to stake (the staking is rule-bound).
   3. The provider does not guarantee rewards; any yield arises from
      the underlying network's mechanics, not from the provider's
      managerial efforts.

2. **Willkie Farr & Gallagher LLP Liquid Staking Receipt template
   memo (public reference filings).** Provides the structural language
   used by Lido (stETH), Jito (jitoSOL), Kelp (rsETH), Marinade
   (mSOL), and other receipt-token-classified positions.

3. **a16z Crypto Policy Framework, "Liquid Staking and the
   Securities Laws" (2024).** Maps the LSR position to Howey factors.

4. **EU Markets in Crypto-Assets Regulation (MiCA), Article 4.**
   Crypto-asset definitions and the carve-out for instruments that
   "merely represent a deposit." MiCA's reasoning is parallel to the
   Aug 5 statement.

## 3. Applying the SEC August 5 conditions to sAERE

### 3.1 Condition 1 — receipt merely evidences deposited crypto

The `sAERE.sol` contract is an OpenZeppelin v4.9 ERC-4626 vault. The
constructor takes a single immutable argument — the WAERE token
address — and exposes only the standard ERC-4626 surface:
`deposit`, `mint`, `withdraw`, `redeem`, plus the read-only
`convertToAssets` / `convertToShares` / `totalAssets` / `pricePerShare`
helpers. There is no minting of sAERE outside `deposit` / `mint`; no
function that allocates sAERE for "services rendered"; no function that
issues sAERE to a treasury reserve, founder vest, or grant program.

The 1,000 wei dead-share seed minted at construction is forwarded
permanently to `0x000000000000000000000000000000000000dEaD`. Those
shares cannot be redeemed. They exist solely to defeat the well-known
ERC-4626 inflation attack on the first depositor.

The receipt does evidence a deposit, and only a deposit. ✅

### 3.2 Condition 2 — no provider discretion over staking

This is the most important condition. AERE Network uses **Hyperledger
Besu QBFT consensus**, not Proof-of-Stake. There is no validator
delegation marketplace, no staking yield, and no "where to stake"
decision the provider could exercise discretion over.

The WAERE deposited into the sAERE vault is held inert in the vault's
balance. The protocol does not delegate it, lend it out, or stake it
anywhere. No off-chain agent makes any decision about the underlying
position.

Protocol revenue accrues to sAERE by a separate, immutable on-chain
mechanism: the `AereSink.sol` contract. AereSink is also bytecode-
immutable; its three bucket percentages (BURN / BUYBACK-AND-BURN /
STAKER-YIELD) are constructor-set and cannot be changed by any address.
The Foundation does not select which fee streams flow into AereSink —
fee-source contracts call `flush()` permissionlessly.

There is no provider discretion. The Foundation cannot raise, lower,
pause, or redirect the rate at which sAERE accrues. ✅

### 3.3 Condition 3 — no promised reward

The sAERE contract neither emits an APY parameter nor advertises a
yield. The publicly displayed conversion ratio is derived live from
on-chain state. Marketing materials (the `aere.network/stake` page,
this document, the whitepaper) discuss the **mechanism** by which
fees can lift the ratio — not a guaranteed return number.

No section of the website, X account, or developer documentation will
state "sAERE earns X% APY". (Where a target appears, it is labelled as
target post-launch and explicitly disclaimed as not a promise.) ✅

## 4. Howey factor mapping

| Howey factor | sAERE position |
|---|---|
| Investment of money | Yes — depositor sends WAERE in. |
| Common enterprise | Partial — sAERE holders share the vault's exchange rate, but there is no horizontal pooling beyond the immutable mechanism. |
| Reasonable expectation of profit | The expectation, if any, is created by the **decentralised network's fee throughput**, not by a managerial counterparty. |
| Profits derived from the efforts of others | **No.** The "others" do not exist as a defined party. AereSink runs on validator nodes that are not contractually obligated to the Foundation, processes fees from a permissionless dApp ecosystem, and routes them deterministically. There is no entrepreneurial party whose efforts the depositor relies on for profit. |

A receipt-token classification turns specifically on the fourth factor.
The deposit-and-receive structure with no discretionary management of
the underlying mirrors the rationale by which stETH, jitoSOL, and
rsETH are positioned outside the securities regime.

## 5. Immutability checklist

The classification depends on sAERE remaining immutable. The contract
has:

- ✅ No `Ownable` / `AccessControl` / role-based admin
- ✅ No upgrade proxy (Transparent, UUPS, Beacon, Diamond, none)
- ✅ No `pause()` function
- ✅ No `setRouter`, `setFee`, `setRecipient`, `setHarvester`, `setManager`
- ✅ No `transferOwnership`
- ✅ No `sweep()`, `rescue()`, `withdraw(address,uint256)` that pulls from the vault
- ✅ ERC-4626 base from OpenZeppelin v4.9 with no virtual function overrides that introduce state changes outside the standard

Test coverage in `test/saere-sink.test.js` includes a low-level call
of each common admin selector against the deployed bytecode to confirm
none returns a value.

If a future deployment violates any of these properties, the new
deployment is no longer classified by this memo.

## 6. AereSink classification

The AereSink contract is, in the same sense as sAERE, **immutable code
operating a deterministic routing rule**. It is not a security in
itself (it does not issue any token, give the holder any claim on a
counterparty, or promise a return).

It is also non-discretionary: the three bucket percentages, the burn
vault address, the sAERE vault address, the DEX router address, and
the max slippage are all set at construction and immutable thereafter.
The contract has no admin, no upgrade proxy, no pause.

## 7. Re-classification triggers

If any of the following occur, this memo is **invalidated** and a new
analysis is required:

1. sAERE upgraded to a non-immutable implementation (e.g., proxy
   pattern wired in front of the vault).
2. AereSink's bucket percentages exposed via a setter.
3. Foundation acquires the ability to choose which fee streams flow
   into AereSink.
4. Marketing materials begin promising an APY number.
5. sAERE acquires governance utility (voting power, fee discount
   entitlement, airdrop entitlement) beyond the bare share claim.
6. The Foundation begins to earn yield on its own seed deposit
   (creating a "common enterprise" with depositors in which it has
   asymmetric profit interest).

## 8. Published location

This memo is published at
`https://aere.network/legal/saere-classification.pdf`. Its keccak256
hash is committed on-chain at deploy time via a zero-value transaction
to `0x…dead` with calldata `bytes4("SAERE")||keccak256(file)`.

The on-chain anchor lets any third party verify, from the public
explorer, that the published version is the version this contract was
deployed against.

## 9. Counsel and review

This document is a self-memo. AERE Foundation has not engaged outside
counsel as of the publication date. The Foundation invites independent
review and will publish responses received from licensed counsel in
either the US or EU jurisdictions.

— *AERE Foundation*
