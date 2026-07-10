// prove-paymaster-v2-live-lock.js
//
// GOLD-STANDARD live proof on chain 2800: create a REAL lock on the REAL
// AereLockedStaking, then show via eth_call that
//   * V1 (0xD16C...) .stakedOf(deployer) HARD-REVERTS  (the live bug)
//   * V2 .stakedOf(deployer) returns the real locked amount
// then early-exit to recover the principal (only gas spent, fully reversible).
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/prove-paymaster-v2-live-lock.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const LOCKED_STAKING = "0x21108c28A849b05aE6b7a3a5bc435C9Bc897E7Ad";
const V1_STAKE_QUOTA = "0xD16C86D792444c2667A26dB62f01b90FC0DaB87b";
const OUT = path.join(__dirname, "..", "deployments", "paymaster-v2-fix.json");
const ONE = 10n ** 18n;

async function main() {
  const [deployer] = await ethers.getSigners();
  const dep = deployer.address;
  const V2 = JSON.parse(fs.readFileSync(OUT, "utf8")).AereStakeQuotaPaymasterV2.address;
  console.log("deployer:", dep);
  console.log("V2 stake-quota:", V2);
  console.log("balance before:", ethers.formatEther(await ethers.provider.getBalance(dep)), "AERE");

  const locked = await ethers.getContractAt(
    [
      "function stake(uint8 tier) payable returns (uint256)",
      "function earlyExit(uint256 lockId)",
      "function lockCount(address) view returns (uint256)",
      "function getLock(address,uint256) view returns (uint256 amount, uint64 startedAt, uint64 unlockAt, uint8 tier, bool withdrawn)",
    ],
    LOCKED_STAKING, deployer
  );
  const v1 = await ethers.getContractAt(
    ["function stakedOf(address) view returns (uint256)", "function dailyQuotaOf(address) view returns (uint256)"],
    V1_STAKE_QUOTA, deployer
  );
  const v2 = await ethers.getContractAt(
    ["function stakedOf(address) view returns (uint256)", "function dailyQuotaOf(address) view returns (uint256)"],
    V2, deployer
  );

  const lockIdBefore = await locked.lockCount(dep);
  console.log("\n== create REAL lock (tier 0, 1 AERE) ==");
  const tx = await locked.stake(0, { value: ONE });
  const rc = await tx.wait();
  console.log("stake tx", rc.hash, "status", rc.status, "block", rc.blockNumber);
  const lockId = lockIdBefore; // new lock index
  const lock = await locked.getLock(dep, lockId);
  console.log(`lock #${lockId}: amount=${lock.amount.toString()} unlockAt=${lock.unlockAt} withdrawn=${lock.withdrawn}`);

  console.log("\n== eth_call proof against LIVE state ==");
  let v1Reverted = false, v1Msg = "";
  try {
    const s = await v1.stakedOf.staticCall(dep);
    console.log("  V1.stakedOf(deployer) =", s.toString(), "  (expected: REVERT — bug NOT reproduced!)");
  } catch (e) {
    v1Reverted = true; v1Msg = (e.shortMessage || e.message || "").slice(0, 120);
    console.log("  V1.stakedOf(deployer) -> REVERT  (the live bug):", v1Msg);
  }
  const v2s = await v2.stakedOf.staticCall(dep);
  const v2q = await v2.dailyQuotaOf.staticCall(dep);
  console.log("  V2.stakedOf(deployer) =", v2s.toString(), "(=", ethers.formatEther(v2s), "AERE)");
  console.log("  V2.dailyQuotaOf(deployer) =", v2q.toString(), "(1 AERE < 50-AERE floor -> 0 is expected)");

  const proofOK = v1Reverted && v2s === ONE;
  console.log("\n  PROOF:", proofOK ? "PASS — V1 reverts, V2 reads the real lock (1 AERE)" : "CHECK RESULTS ABOVE");

  console.log("\n== recover principal via earlyExit ==");
  const ex = await locked.earlyExit(lockId);
  const exRc = await ex.wait();
  console.log("earlyExit tx", exRc.hash, "status", exRc.status);
  const lockAfter = await locked.getLock(dep, lockId);
  console.log("lock withdrawn now:", lockAfter.withdrawn);
  console.log("balance after :", ethers.formatEther(await ethers.provider.getBalance(dep)), "AERE");

  // append proof to deployments JSON
  const j = JSON.parse(fs.readFileSync(OUT, "utf8"));
  j.liveLockProof = {
    lockedStaking: LOCKED_STAKING,
    staker: dep,
    lockId: Number(lockId),
    stakeTx: rc.hash,
    stakedAmountWei: ONE.toString(),
    v1_stakedOf: v1Reverted ? "REVERT (live bug reproduced): " + v1Msg : "did not revert",
    v2_stakedOf: v2s.toString(),
    v2_dailyQuota: v2q.toString(),
    earlyExitTx: exRc.hash,
    recovered: lockAfter.withdrawn,
    verdict: proofOK ? "PASS" : "REVIEW"
  };
  fs.writeFileSync(OUT, JSON.stringify(j, null, 2));
  console.log("\nappended liveLockProof to", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
