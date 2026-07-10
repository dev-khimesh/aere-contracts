# AERE Network Contracts

Smart contracts for **AERE Network**, a public EVM Layer 1 (chain ID **2800**) with
sub-second finality. This repository holds the Solidity source, the Hardhat test
suite, the deploy scripts, and address records for the contracts that are live on
mainnet today.

## What AERE is

- **Public EVM Layer 1.** Standard EVM semantics, standard tooling (Hardhat, ethers,
  MetaMask). No forked runtime surprises.
- **Chain ID 2800.** Native gas token is AERE.
- **QBFT consensus with ~0.5s block time and 0.5s finality.** Blocks are final when
  produced. There is no probabilistic reorg window like Nakamoto chains.
- **RPC:** `https://rpc.aere.network` · **Explorer:** `https://explorer.aere.network`
- **Testnet:** chain ID 2801, `https://testnet-rpc.aere.network`

## What is in this repository

- `contracts/` — 181 Solidity sources: the token, staking and governance, the
  post-quantum verifier suite, modular ERC-4337 accounts, cross-chain messaging,
  the zk-verifier stack, compliance and RWA primitives, the sink/sAERE flywheel,
  DePIN compute, and agentic settlement.
- `test/` — 71 Hardhat/Mocha test files plus KAT and ACVP fixtures (Falcon, ML-DSA,
  SPHINCS+, XMSS, KZG, Halo2).
- `scripts/` and `deploy/` — deployment and on-chain verification scripts.
- `deployments/` — address-record JSON files, one per deployed stack. These contain
  public data only (contract addresses, deploy tx hashes, block numbers). No private
  keys or seed phrases are stored in this repo.
- `docs/` — mechanics notes, a hardening report, and the sAERE receipt-token
  classification memo.

## Install, compile, test

Requires Node.js 18+ and npm.

```bash
npm install
npx hardhat compile
npx hardhat test
```

The Solidity toolchain is solc `0.8.23` with `viaIR` and the optimizer enabled
(`runs: 1`, tuned for contract size). A single Cancun-EVM canary contract compiles
under `0.8.24` targeting the `cancun` EVM version. Configuration lives in
`hardhat.config.js`.

To run against a network, copy the environment template and set your own values:

```bash
cp .env.example .env
# set PRIVATE_KEY, AERE_RPC_URL, etc. in .env
npx hardhat run scripts/<script>.js --network aere
```

No secrets are committed. `hardhat.config.js` reads `PRIVATE_KEY`, `MNEMONIC`, and
RPC URLs from the environment.

## Deployed contracts (chain 2800)

Canonical, live addresses. Deprecated versions are omitted here; see
`deployments/*.json` for full historical records and per-stack notes.

### Genesis and core

| Contract | Address |
|---|---|
| Foundation (treasury / owner) | `0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3` |
| WAERE (wrapped AERE) | `0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8` |
| AereTreasury | `0x687933AE7ea4927867AC227F1b60d476003e6119` |
| AereStakingV2 | `0x1D95eF6D17aeAB732dF914Ba2d018c270BC155FC` |
| AereConsensus | `0xF8bDDad4aDACF9d38711e8f9aFC8a2697aBF0d47` |

### Post-quantum verifier suite (on-chain PQC)

A full suite of NIST post-quantum signature verifiers running on-chain, validated
bit-for-bit against official NIST KAT / ACVP vectors, plus a PQC-secured smart
account whose sole owner is a Falcon-512 public key.

| Contract | Address |
|---|---|
| AereFalcon512Verifier | `0x4E8e9682329e646784fB3bd01430aA4bA54D8fFC` |
| AereFalcon1024Verifier | `0xF0aFA59BaB2058e4B6e6B424b7f76750F1F66e36` |
| AereMLDSA44Verifier (ML-DSA-44 / Dilithium) | `0xf1F7A6Acd82D5DAf9AF3166a2F736EE52C5F85AE` |
| AereSphincsVerifier (SLH-DSA-SHA2-128s) | `0xAfFc9F8d950969b46b54e77758BbFf7e000c87e6` |
| AereXmssVerifier | `0x77b14E264D0bb08d304d4e0E527F0fCdFc88B112` |
| AereLatticeVerifier | `0x60c06E6A3CC201B46A16650be096C6E45424dfD9` |
| AerePQCVerifier | `0x1cE2949e8cE3f1A77b178aF767a4455c08ec6F82` |
| AerePQCAccountFactory | `0xd5315Ea7caa60d320c4f34b1bEd70dd9cc02CE58` |
| AerePQCAccount (sample) | `0xa42a5e7F72E46BadC11367650Ec34D676194326f` |

### Modular ERC-4337 accounts, session keys, social recovery

| Contract | Address |
|---|---|
| AereEntryPointV2 | `0x8D6f40598d552fF0Cb358b6012cF4227B86aF770` |
| AerePasskeyAccountFactoryV2 (MultiOwnable, EIP-1271, recovery) | `0x5FFa9a6487DA4641a1A1e7900ff2bD4525D34fdA` |
| AerePasskeyAccountFactory (v1) | `0xfB0eF980667A79Fe1AB69c5f2d512118F1B30739` |
| AereEntryPoint (v1) | `0x19773ba45287A64B05d0BCBD59D1371BF51Bd5D2` |
| AereTokenPaymasterV2 | `0x217f56a5b0C7f35abe4D2fff924A6c13B85d7243` |
| AereStakeQuotaPaymasterV2 | `0xE50464ca7E8E7F542D1816B3172a2330cFE384E8` |
| AereOnboardingPaymaster | `0x4058E406475Dbed7056Aee0c808f293F05fEa879` |
| AereAppPaymasterFactory | `0xEC22603E8712cBc5c31E53370D10f1a80CcB4DF0` |
| AereDelegate7702 (EIP-7702) | `0x5673D92080efbd0987402E9335c14200d0a5EaeF` |
| AereHybridAuth (ECDSA + Falcon-512) | `0xc20390C9656ECe1AE37603c84E395bC898b3FAA1` |
| ERC6551Registry | `0x7fFdA0AcDeB919938dB91dbEa779D841c833EF68` |
| AereTokenBoundAccount | `0xBc5e24180f3F75DC6b1965E4aaD3D4F184b6F9E2` |

### Cross-chain (Hyperlane v3 + ERC-7683 intents)

| Contract | Address |
|---|---|
| AereMessenger (Hyperlane v3 Mailbox) | `0xe54c2329f0786CFE3420c566B646148D25477325` |
| AereIGP (interchain gas paymaster) | `0x61B48615F490A23945988c92835eF35fdD86E837` |
| AereSpokePool (Across-style) | `0xCAB1DBA5f6F06198000C20a974d675f1B3181AbD` |
| AereERC7683 | `0x67Fb9830e3a2BC06cEb641cfF3beD87b273ccb29` |

### ZK verifiers (SP1, RISC Zero, KZG, Halo2, storage proof)

| Contract | Address |
|---|---|
| SP1VerifierGateway | `0x9ca479C8c52C0EbB4599319a36a5a017BCC70628` |
| SP1 Groth16 verifier (v6.1.0) | `0xb5456d48bFdA70635c13b6CBE1Ad0310Dc0171aD` |
| SP1 Plonk verifier (v6.1.0) | `0x24a7a85E6D9A2b120F2730880bE7283dFB14d29B` |
| RiscZeroVerifierRouter | `0x3f7015BC3290e63F7EC68ecF769b00aB296a249C` |
| RiscZeroGroth16Verifier | `0xb6fD00D88Bf8B08d6371d2D98E0e239B89Ab5B9D` |
| AereKZGVerifier (EIP-4844 point evaluation) | `0x6596307BD8f54d9A91FE364EBC3e594F200AC862` |
| AereHalo2CubicVerifier (Halo2 PLONK over bn254) | `0x414Cfe640B2770856d3D7262a7a3729f5c07dC55` |
| AereStorageProofVerifier (MPT storage coprocessor) | `0xF9a1A183bEb3147D88dA5927301683fEbFb9362E` |
| AereProofRegistry (multi-prover attestation log) | `0x0A9b09677DbE995ACfC0A28F0033e68F068517Ee` |
| AereZKScreen (v3) | `0x3A097A459FD26aC79573aCB5adB51430e473C2f1` |

### Sink / sAERE flywheel

| Contract | Address |
|---|---|
| sAERE (ERC-4626 receipt) | `0xA2125bE9C6fd4196D9F94757Df18B3a2A5e650b0` |
| AereSink (immutable 3-bucket router) | `0x69581B86A48161b067Ff4E01544780625B231676` |
| AereBugBountyVault | `0x253fDCb248649396CBDaD320F81869A570d69cD3` |

### Compliance, RWA, settlement

| Contract | Address |
|---|---|
| AereSanctionsRegistry (OFAC SDN Merkle registry) | `0xb7d235718D99560F6EA4Fc5eAea2F8a306A3Cacf` |
| AereTravelRuleHashRegistry | `0xcF0E2e010E6e4506672019b1e570874AEeBC4c84` |
| AereCompliancePoolV2 | `0xB144c923572E5Ac1B6B961C4ccfec36917173465` |
| AereSettlementHub | `0x2a02fD80c16293D2B5D8a295F31D1a6E6a582c02` |
| AereNavOracle (reserve-attestation oracle) | `0xC8D12E44f10b03477330b35115b432750831fEBD` |
| AereLendingOracle | `0xc0f18A567067F1B84BDf75eDEbFaDdCBb70A4C49` |

### Agentic settlement, DePIN, parallel EVM

| Contract | Address |
|---|---|
| AereComputeMarket (DePIN compute rail) | `0xf0c8178a5d9feb0f70C5f184e79edeEDaddcF350` |
| AereAgentV2 | `0x3FAcb997eb4252341052e7c84a86fCa0513c4490` |
| AERE402FacilitatorV2 (x402-compatible) | `0xFC2f7FAa94919caF1126b3c995F0F6AcCef291de` |
| AereInferNet | `0xba76891DB84B9755613dE3A1c7F3902BB6bbf856` |
| AereBlockSTMRegistry (parallel-EVM hints) | `0x98E2C3e615841919d173D8FF642514c5902E8A28` |

The full canonical address set, including deprecated versions and per-contract notes,
is maintained in the AERE SDK and mirrored in this repo's `deployments/` records.

## Verify on-chain

Every address above is a live contract on chain 2800. You can read any of them
directly against the public RPC. For example, to read the owner of the sink:

```bash
curl -s https://rpc.aere.network \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getCode","params":["0x69581B86A48161b067Ff4E01544780625B231676","latest"]}'
```

A non-empty `result` confirms deployed bytecode. Use the block explorer at
`https://explorer.aere.network` to inspect transactions, or point Hardhat/ethers at
the RPC and call the contract views directly.

## Honest limitations

This repo describes what is genuinely deployed and tested. It also states what is not.

- **Decentralization.** AERE currently runs a Foundation-operated validator set with
  a QBFT consensus. Oracles, DA committees, and MPC committees described in the code
  are Foundation-run at bootstrap and decentralize as independent operators join.
  Treat the current network as centralized in operation while the contract
  primitives themselves are permissionless where stated.
- **Post-quantum accounts.** A full Falcon-512 signature verification is heavy
  (roughly 10.5M gas per authentication). It fits under the per-transaction gas cap
  and works end to end, but a native SHAKE precompile would be required to make it
  cheap. Falcon-1024 and ML-DSA-44 full verifies are view-only or recorded because a
  full on-chain verify approaches the per-transaction gas cap.
- **Confidential MPC.** The threshold-MPC layer is semi-honest secure against a
  colluding minority. It is not malicious-secure (no MACs / cheater detection). A TEE
  attestation path is not built because the reference host lacks usable SEV-SNP / TDX
  / SGX attestation.
- **Storage proofs.** The storage-proof verifier proves a value against a given state
  root. Establishing that the given root is canonical is the caller's responsibility.
- **RWA and multi-stablecoin markets.** Several lending and warp-route deployments are
  pending bridged assets and a USDC.e bootstrap; those are marked pending in the
  address records rather than shown as live.
- **Audits.** The contracts carry an extensive test and fuzz suite. External
  competitive audits are planned and not yet complete. Nothing here is a guarantee of
  security. Use at your own risk.

## Repository layout

```
contracts/     Solidity sources (grouped by domain)
test/          Hardhat/Mocha tests + KAT/ACVP fixtures
scripts/       deployment and on-chain verification scripts
deploy/        additional deploy scripts (stacks, probes)
deployments/   address-record JSON per deployed stack
docs/          mechanics, hardening report, sAERE memo
hardhat.config.js
```

## License

MIT. See [LICENSE](./LICENSE).
