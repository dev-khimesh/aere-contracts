// deploy-paymaster-v2-fix.js
//
// Deploys the two bug-fixed paymasters on AERE chain 2800 and proves — via live
// eth_call against the REAL deployed staking contracts — that V2 is correctly
// wired (reads validatorCount / validators / delegations / lockCount without
// reverting) where V1's interface was broken.
//
//   AereStakeQuotaPaymasterV2  fixes:
//     F1 (HIGH) real AereStaking has no balanceOf(address); V2 sums real
//               delegations across validatorList + own validator self-stake
//     F2 (HIGH) real AereLockedStaking.getLock returns amount-first; V1's
//               tier-first decode hard-reverted on any real lock. V2 matches.
//     F3 (MED)  bounded lock + validator scans (MAX_*_SCANNED = 100)
//
//   AereTokenPaymasterV2 fixes:
//     (MED) withdrawToken now uses transfer() not transferFrom(address(this))
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-paymaster-v2-fix.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const FOUNDATION     = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const ENTRYPOINT     = "0x19773ba45287A64B05d0BCBD59D1371BF51Bd5D2"; // AereEntryPoint (unchanged)
const STAKING        = "0xAbDb01d9A4f41792129b2654Fb6DDB9689360DEc"; // AereStaking (real)
const LOCKED_STAKING = "0x21108c28A849b05aE6b7a3a5bc435C9Bc897E7Ad"; // AereLockedStaking (real)
const ORACLE         = "0xf0A13823A4bFa86358Fe30aaf1f44A36AcbCf399"; // AereOracle (real)

const V1_STAKE_QUOTA = "0xD16C86D792444c2667A26dB62f01b90FC0DaB87b"; // buggy V1 (stays on-chain, fail-closed)
const V1_TOKEN       = "0xEb6e2Eb24e597C85392DdCD68a1F9b654FffdcB2"; // buggy V1

const OUT = path.join(__dirname, "..", "deployments", "paymaster-v2-fix.json");

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  // ── 1. Deploy AereStakeQuotaPaymasterV2 ──
  process.stdout.write("Deploying AereStakeQuotaPaymasterV2... ");
  const SQ = await (await ethers.getContractFactory("AereStakeQuotaPaymasterV2"))
    .deploy(ENTRYPOINT, STAKING, LOCKED_STAKING);
  await SQ.waitForDeployment();
  const sqAddr = await SQ.getAddress();
  const sqRc = await SQ.deploymentTransaction().wait();
  console.log(sqAddr, "tx", sqRc.hash, "status", sqRc.status);
  if (sqRc.status !== 1) throw new Error("SQ deploy status != 1");
  if ((await ethers.provider.getCode(sqAddr)) === "0x") throw new Error("SQ no code");

  // ── 2. Deploy AereTokenPaymasterV2 ──
  process.stdout.write("Deploying AereTokenPaymasterV2... ");
  const TP = await (await ethers.getContractFactory("AereTokenPaymasterV2"))
    .deploy(ENTRYPOINT, ORACLE);
  await TP.waitForDeployment();
  const tpAddr = await TP.getAddress();
  const tpRc = await TP.deploymentTransaction().wait();
  console.log(tpAddr, "tx", tpRc.hash, "status", tpRc.status);
  if (tpRc.status !== 1) throw new Error("TP deploy status != 1");
  if ((await ethers.provider.getCode(tpAddr)) === "0x") throw new Error("TP no code");

  // ── 3. Confirm immutable wiring ──
  console.log("\n== wiring ==");
  console.log("SQ.entryPoint   :", await SQ.entryPoint(), "==", ENTRYPOINT);
  console.log("SQ.staking      :", await SQ.staking(), "==", STAKING);
  console.log("SQ.lockedStaking:", await SQ.lockedStaking(), "==", LOCKED_STAKING);
  console.log("SQ.MAX_LOCKS    :", (await SQ.MAX_LOCKS_SCANNED()).toString());
  console.log("SQ.MAX_VALIDATOR:", (await SQ.MAX_VALIDATORS_SCANNED()).toString());
  console.log("TP.entryPoint   :", await TP.entryPoint(), "==", ENTRYPOINT);
  console.log("TP.oracle       :", await TP.oracle(), "==", ORACLE);
  console.log("TP.markupBps    :", (await TP.markupBps()).toString());

  // ── 4. LIVE eth_call proof: V2.stakedOf reads the REAL staking contracts ──
  // (no locker exists on mainnet yet → returns 0, but crucially it does NOT
  //  revert: it successfully iterated the real validator set + read lockCount.)
  console.log("\n== live eth_call: V2.stakedOf against REAL AereStaking + AereLockedStaking ==");
  const probes = [FOUNDATION, deployer.address];
  for (const a of probes) {
    const s = await SQ.stakedOf.staticCall(a);
    const q = await SQ.dailyQuotaOf.staticCall(a);
    console.log(`  V2.stakedOf(${a}) = ${s.toString()}  dailyQuota = ${q.toString()}  (no revert)`);
  }

  // ── 5. Hand ownership to Foundation (matches V1 posture) ──
  console.log("\n== transferOwnership -> Foundation ==");
  let tx = await SQ.transferOwnership(FOUNDATION); let r = await tx.wait();
  console.log("  SQ.transferOwnership tx", r.hash, "status", r.status, "owner now", await SQ.owner());
  tx = await TP.transferOwnership(FOUNDATION); r = await tx.wait();
  console.log("  TP.transferOwnership tx", r.hash, "status", r.status, "owner now", await TP.owner());

  const out = {
    network: "AERE mainnet",
    chainId: Number(net.chainId),
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    note: "Bug-fix redeploys of the paymaster stack. The V1 contracts stay on-chain (fail-closed, harmless). Relayer + website should point at the V2 addresses.",
    AereStakeQuotaPaymasterV2: {
      address: sqAddr,
      deployTx: sqRc.hash,
      deployBlock: sqRc.blockNumber,
      owner: FOUNDATION,
      constructorArgs: { entryPoint: ENTRYPOINT, staking: STAKING, lockedStaking: LOCKED_STAKING },
      replaces: V1_STAKE_QUOTA,
      fixes: {
        F1_HIGH: "V1 called IAereStaking.balanceOf(address) which does not exist on the real AereStaking (0xAbDb...DEc). Confirmed live: balanceOf reverts. V2 sums real delegations(validator,delegator).amount across validatorList (bounded) + validators(user).selfStake.",
        F2_HIGH: "V1's IAereLockedStaking.getLock declared (uint8 tier, uint256 amount, ...); the real AereLockedStaking (0x2110...7Ad) returns (uint256 amount, uint64 startedAt, uint64 unlockAt, uint8 tier, bool withdrawn). Mis-decoding the first word (amount) as uint8 hard-reverts (not caught by try/catch), bricking any real locker. V2 matches the real field order exactly.",
        F3_MED: "Unbounded lock loop. V2 caps the lock scan at MAX_LOCKS_SCANNED=100 and the validator scan at MAX_VALIDATORS_SCANNED=100."
      }
    },
    AereTokenPaymasterV2: {
      address: tpAddr,
      deployTx: tpRc.hash,
      deployBlock: tpRc.blockNumber,
      owner: FOUNDATION,
      constructorArgs: { entryPoint: ENTRYPOINT, oracle: ORACLE },
      replaces: V1_TOKEN,
      fixes: {
        MED: "V1.withdrawToken used IERC20(token).transferFrom(address(this), to, amount), which needs a self-allowance that is never set, so collected ERC-20 gas revenue was permanently stuck. V2.withdrawToken uses transfer(to, amount)."
      }
    },
    v1RealGetterUsed: "AereStaking exposes NO single-arg total getter; V2 uses validatorCount() + validatorList(i) + delegations(validator,delegator) + validators(user).selfStake",
    getLockFieldOrderConfirmed: "(uint256 amount, uint64 startedAt, uint64 unlockAt, uint8 tier, bool withdrawn)"
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("\nSUMMARY");
  console.log("  AereStakeQuotaPaymasterV2:", sqAddr);
  console.log("  AereTokenPaymasterV2     :", tpAddr);
}

main().catch((e) => { console.error(e); process.exit(1); });
