// deploy-staking-v2.js
//
// Bug-fix redeploy of AereStaking (0xAbDb01d9A4f41792129b2654Fb6DDB9689360DEc, chain
// 2800) as AereStakingV2. Fixes five confirmed bugs:
//   F2 reward drain on delegate top-up   (settle before amount change)
//   F3 locked validator self-stake       (deregisterValidator + claimUnbonded)
//   F4 re-register bricks delegator unbond(preserve totalDelegated, no list dup)
//   F5 APY ~5x underpay (0.1s-block const)(timestamp accrual + owner-settable rewardRateBps, default 800=8%)
//   LOW commission silently kept          (credited to validator, claimCommission)
//
// V1 currently has 0 validators / 0 staked / 0 balance, so a clean V2 is safe.
//
// Deploys TWO instances that share BYTE-IDENTICAL runtime code (no immutables; owner
// and rewardRateBps live in storage, so eth_getCode is an exact match), which proves
// the canonical's logic == the twin's logic == the locally compiled artifact that the
// 12-test proof suite (test/audit-fix-v2-staking-2026-07.test.js) exercises:
//   CANONICAL: owner = Foundation multisig (matches V1). Goes into the SDK. The full
//              validator lifecycle needs owner-only slash + a 500 AERE self-stake, so
//              it is NOT driven here (no Foundation key, and the deployer holds < 500).
//   TWIN     : owner = deployer, so the owner-only surface (setRewardRateBps) can be
//              driven live and the access-control + input guards proven on-chain.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-staking-v2.js --network aere

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const hre = require("hardhat");
const { ethers } = hre;

const OUT = path.join(__dirname, "..", "deployments", "staking-v2.json");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const V1         = "0xAbDb01d9A4f41792129b2654Fb6DDB9689360DEc";

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  // source sha256 (identity anchor vs local)
  const srcPath = path.join(__dirname, "..", "contracts", "staking", "AereStakingV2.sol");
  const srcSha = crypto.createHash("sha256").update(fs.readFileSync(srcPath)).digest("hex");
  console.log("AereStakingV2.sol sha256:", srcSha);

  const F = await ethers.getContractFactory("AereStakingV2");

  // ─────────────────── CANONICAL (owner = Foundation) ───────────────────
  console.log("\n== CANONICAL AereStakingV2 (owner = Foundation) ==");
  const canon = await F.deploy(FOUNDATION);
  await canon.waitForDeployment();
  const canonAddr = await canon.getAddress();
  const crc = await canon.deploymentTransaction().wait();
  console.log("deployed:", canonAddr, "tx", crc.hash, "block", crc.blockNumber, "status", crc.status);
  if (crc.status !== 1) throw new Error("canonical deploy status != 1");

  const rv = {
    owner: await canon.owner(),
    MIN_VALIDATOR_SELF_STAKE: (await canon.MIN_VALIDATOR_SELF_STAKE()).toString(),
    MIN_DELEGATION: (await canon.MIN_DELEGATION()).toString(),
    UNBONDING_PERIOD: (await canon.UNBONDING_PERIOD()).toString(),
    SLASH_RATE_BPS: (await canon.SLASH_RATE_BPS()).toString(),
    MAX_COMMISSION_BPS: (await canon.MAX_COMMISSION_BPS()).toString(),
    rewardRateBps: (await canon.rewardRateBps()).toString(),
    MAX_REWARD_RATE_BPS: (await canon.MAX_REWARD_RATE_BPS()).toString(),
    YEAR: (await canon.YEAR()).toString(),
    totalStaked: (await canon.totalStaked()).toString(),
    validatorCount: (await canon.validatorCount()).toString(),
  };
  console.log("canonical reads:", JSON.stringify(rv));
  if (rv.owner.toLowerCase() !== FOUNDATION.toLowerCase()) throw new Error("owner mismatch");
  if (rv.MIN_VALIDATOR_SELF_STAKE !== ethers.parseEther("500").toString()) throw new Error("min self-stake mismatch");
  if (rv.rewardRateBps !== "800") throw new Error("rewardRateBps default mismatch");

  // ─────────────────── TWIN (owner = deployer) ───────────────────
  console.log("\n== TWIN AereStakingV2 (owner = deployer) ==");
  const twin = await F.deploy(deployer.address);
  await twin.waitForDeployment();
  const twinAddr = await twin.getAddress();
  const trc = await twin.deploymentTransaction().wait();
  console.log("deployed:", twinAddr, "tx", trc.hash, "block", trc.blockNumber, "status", trc.status);
  if (trc.status !== 1) throw new Error("twin deploy status != 1");

  // ── bytecode identity: canon == twin == local artifact (no immutables) ──
  const art = await hre.artifacts.readArtifact("AereStakingV2");
  const refCode = art.deployedBytecode;
  const canonCode = await ethers.provider.getCode(canonAddr);
  const twinCode = await ethers.provider.getCode(twinAddr);
  const canonEqTwin = canonCode === twinCode;
  const canonEqArtifact = canonCode === refCode;
  console.log("runtime code canon == twin     :", canonEqTwin, " (", (canonCode.length - 2) / 2, "bytes )");
  console.log("runtime code canon == artifact :", canonEqArtifact);
  if (!canonEqTwin) throw new Error("canon/twin runtime code differ (unexpected: no immutables)");
  if (!canonEqArtifact) throw new Error("on-chain code != locally compiled artifact deployedBytecode");

  // ── drive the owner-only F5 parameter live on the twin ──
  console.log("\n-- twin: setRewardRateBps (owner path) --");
  const before = (await twin.rewardRateBps()).toString();
  const s1 = await (await twin.setRewardRateBps(500)).wait();   // 5%
  const mid = (await twin.rewardRateBps()).toString();
  const s2 = await (await twin.setRewardRateBps(800)).wait();   // back to 8%
  const after = (await twin.rewardRateBps()).toString();
  console.log(`rewardRateBps ${before} -> ${mid} (tx ${s1.hash}) -> ${after} (tx ${s2.hash})`);
  if (before !== "800" || mid !== "500" || after !== "800") throw new Error("setRewardRateBps did not take");

  // ── on-chain guard/access-control proofs via eth_call (from override), $0 ──
  console.log("\n-- twin: on-chain guard proofs (eth_call) --");
  const guards = {};
  // access control: a non-owner cannot set the rate
  try { await twin.setRewardRateBps.staticCall(1600, { from: FOUNDATION }); guards.nonOwnerSetRate = "(did not revert!)"; }
  catch (e) { guards.nonOwnerSetRate = revertOf(e); }
  // range guards
  try { await twin.setRewardRateBps.staticCall(0, { from: deployer.address }); guards.rateZero = "(did not revert!)"; }
  catch (e) { guards.rateZero = revertOf(e); }
  try { await twin.setRewardRateBps.staticCall(10001, { from: deployer.address }); guards.rateTooHigh = "(did not revert!)"; }
  catch (e) { guards.rateTooHigh = revertOf(e); }
  // F3 function exists + wired: deregister from a non-validator
  try { await twin.deregisterValidator.staticCall({ from: deployer.address }); guards.deregisterNonValidator = "(did not revert!)"; }
  catch (e) { guards.deregisterNonValidator = revertOf(e); }
  // min self-stake guard on register
  try { await twin.registerValidator.staticCall(0, { from: deployer.address, value: ethers.parseEther("1") }); guards.registerBelowMin = "(did not revert!)"; }
  catch (e) { guards.registerBelowMin = revertOf(e); }
  // LOW-fix function exists + wired: claimCommission with nothing
  try { await twin.claimCommission.staticCall({ from: deployer.address }); guards.claimCommissionNothing = "(did not revert!)"; }
  catch (e) { guards.claimCommissionNothing = revertOf(e); }
  console.log(JSON.stringify(guards, null, 2));
  for (const [k, v] of Object.entries(guards)) {
    if (String(v).includes("did not revert")) throw new Error("guard did not trigger: " + k);
  }

  const out = {
    network: "AERE mainnet",
    chainId: Number(net.chainId),
    contract: "AereStakingV2",
    replaces: V1,
    replacesReason: "five confirmed bugs in live AereStaking (V1): F2 reward drain on top-up (HIGH), F3 locked validator self-stake (HIGH), F4 re-register bricks delegator unbond (MED), F5 APY ~5x underpay from a 0.1s-block reward constant (MED), plus LOW validator commission silently kept. V1 had 0 validators / 0 staked / 0 balance, so a clean V2 is safe (no migration).",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    sourceSha256: srcSha,
    solc: "0.8.23 (optimizer runs=1, viaIR)",
    fixes: {
      F2_rewardDrainOnTopUp: {
        severity: "HIGH",
        v1: "delegate() only set lastClaimBlock on the FIRST delegation; a top-up left it unchanged, so freshly-added stake retroactively earned a full period of rewards (~10x inflation for a 9x top-up).",
        v2: "every amount-changing path (_settle) accrues pending rewards and advances lastClaimTime BEFORE changing d.amount, so a top-up earns 0 retroactive reward. Proven: test 'V2 CORRECTS: top-up settles first' (pendingRewards after top-up == reward on the ORIGINAL stake only).",
      },
      F3_lockedSelfStake: {
        severity: "HIGH",
        v1: "no function returned registerValidator()'s self-stake; unbond/claimUnbonded acted only on delegations, so the bond was locked forever.",
        v2: "deregisterValidator() queues the remaining self-stake into the SAME 7-day unbonding queue; claimUnbonded() releases it. Works on an already-slashed-out validator, so residual post-slash self-stake is recoverable. totalStaked decremented by exactly the live self-stake; slashed value stays in the pool (accounted, not orphaned). Proven: tests 'deregisterValidator + claimUnbonded returns the self-stake' and 'slashed-out validator recovers only the POST-slash self-stake'.",
      },
      F4_reRegisterBricksUnbond: {
        severity: "MED",
        v1: "registerValidator() overwrote the whole Validator struct, zeroing totalDelegated while delegations persisted -> delegator unbond underflowed (panic 0x11); also pushed a DUPLICATE into validatorList.",
        v2: "re-registration preserves totalDelegated / commissionAccrued / delegations, adds self-stake, and pushes to validatorList exactly once (exists flag). Proven: test 'V2 CORRECTS: re-register preserves totalDelegated ... delegator can still unbond' (validatorCount stays 1).",
      },
      F5_apyUnderpay: {
        severity: "MED",
        v1: "pendingRewards divided by a hardcoded 315,360,000 blocks/year (assumes 0.1s blocks). Chain runs ~0.5s blocks (measured 0.5055 s/block), so realized APY was ~1.6% vs the intended 8% (exactly 5x low).",
        v2: "TIMESTAMP-based accrual: reward = amount * rewardRateBps * secondsElapsed / (10000 * 365 days). Immune to block time. Proven: test 'V2 CORRECTS: 1000 AERE for 1 year accrues exactly 80 AERE (8%)'.",
        parameter: "rewardRateBps is OWNER-SETTABLE (default 800 = 8% APY, range 1..MAX_REWARD_RATE_BPS=10000). Foundation tunes tokenomics with no redeploy. Demonstrated live on the twin: 800 -> 500 -> 800.",
      },
      LOW_commissionCredited: {
        severity: "LOW",
        v1: "commission was deducted from each delegator's reward but credited nowhere (silently kept in the pool); no validator claim path.",
        v2: "commission accrues to validators[v].commissionAccrued on every settle and is withdrawn via claimCommission(). Proven: test 'commission accrues to the validator on settle and is withdrawable'.",
      },
    },
    apyParameterFlagForFounder: {
      note: "V2 sets rewardRateBps default 800 (8% APY, matching the whitepaper / genesis rewardRate). V1's EFFECTIVE realized rate at 0.5s blocks was ~160 bps (~1.6% APY). rewardRateBps is a Foundation-owned tokenomics parameter changeable at any time via setRewardRateBps (range 1..10000 bps). The Founder should CONFIRM 8% is the intended live APY.",
      v2DefaultBps: 800,
      v1EffectiveBps: 160,
      settable: true,
      settableRange: "1..10000 bps (0.01%..100% APY)",
    },
    canonical: {
      address: canonAddr,
      deployTx: crc.hash,
      deployBlock: crc.blockNumber,
      owner: FOUNDATION,
      codeBytes: (canonCode.length - 2) / 2,
      readVerification: rv,
      note: "owner = Foundation multisig (matches V1). Full validator lifecycle not driven here (no Foundation key; deployer holds < 500 AERE min self-stake). Behaviour proven by the local test suite against byte-identical logic + the twin below.",
    },
    twin: {
      address: twinAddr,
      deployTx: trc.hash,
      deployBlock: trc.blockNumber,
      owner: deployer.address,
      runtimeCodeIdenticalToCanonical: canonEqTwin,
      runtimeCodeIdenticalToArtifact: canonEqArtifact,
      setRewardRateBps: { before, mid, after, tx500: s1.hash, tx800: s2.hash },
      onChainGuardProofs: guards,
      note: "owner = deployer so the owner-only F5 parameter (setRewardRateBps) is driven live and access-control + range guards are proven on-chain via eth_call.",
    },
    logicIdentityProof: {
      method: "no immutables in AereStakingV2 (owner + rewardRateBps are storage), so eth_getCode(canonical) == eth_getCode(twin) == locally-compiled artifact.deployedBytecode EXACTLY. That ties the deployed bytecode to the exact source the 12-test proof suite exercised.",
      canonEqTwin,
      canonEqArtifact,
      codeBytes: (canonCode.length - 2) / 2,
    },
    proofSuite: "test/audit-fix-v2-staking-2026-07.test.js — 12 passing: each of F2/F3/F4/F5/commission has a V1-reproduces + V2-corrects pair.",
    scopeNotes: [
      "Native AERE only; NOT a token; no minting.",
      "A validator's own self-stake earns no staking reward (only delegations accrue) — same as V1.",
      "Rewards + commission are paid from this contract's native balance, which the Foundation must seed until protocol-level minting is wired to consensus — same as V1.",
      "slash() leaves the slashed AERE in the pool (totalStaked reduced, balance unchanged) as surplus; there is deliberately NO admin withdrawal of principal — same as V1.",
      "V1 (0xAbDb01...0DEc) stays on-chain (0 usage, harmless). Do NOT use it — it has the five bugs above.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("\nSUMMARY canonical AereStakingV2:", canonAddr, " (owner Foundation)");
}

main().catch((e) => { console.error(e); process.exit(1); });
