# Contributing to AERE Network Contracts

Thanks for your interest in AERE Network. This repository holds the Solidity
contracts, tests, and deploy scripts for the AERE Layer 1 (chain 2800).

## Getting started

```bash
npm install
npx hardhat compile
npx hardhat test
```

## Ground rules

- **Tests are required.** Any contract change must ship with Hardhat tests. New
  cryptographic verifiers must be validated against official test vectors (NIST KAT
  or ACVP) where they exist. Look at `test/` for the existing pattern.
- **Keep the toolchain stable.** The default compiler is solc `0.8.23` with `viaIR`
  and the optimizer at `runs: 1`. Do not change global compiler settings to fix a
  single file. Use a per-file override in `hardhat.config.js` instead, as the Cancun
  canary does.
- **No secrets.** Never commit a `.env`, a private key, a mnemonic, or any wallet
  file with a `privateKey` / `mnemonic` / `seed` field. Deployment records under
  `deployments/` must contain public data only (addresses, tx hashes, block numbers).
- **Address records.** When you deploy something new, add an address-record JSON to
  `deployments/` describing the contract, its address, the deploy tx, and the block.

## Pull requests

1. Fork and create a feature branch.
2. Make your change with accompanying tests.
3. Run `npx hardhat compile` and `npx hardhat test` and confirm both pass.
4. Open a pull request describing what changed and why, and how you verified it.

## Reporting security issues

Please do not open public issues for security-sensitive findings. AERE runs a bug
bounty via `AereBugBountyVault` on chain 2800. Reach out through the security contact
listed on the project website so the finding can be triaged responsibly.
