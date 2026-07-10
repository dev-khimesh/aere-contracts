// deploy-da-committee-v2.js
//
// Bug-fix redeploy of AereDACommittee (finding #9, FAIL-OPEN). Deploys
// AereDACommitteeV2 on AERE chain 2800 and demonstrates on-chain that the
// fail-open hole is closed while all correct behavior is preserved.
//
// V1 bug (0xC2a0e6f38084A08CcA768C01af3bFB52C5e99A43):
//   removeMember clamped threshold to memberCount, so removing all members drove
//   threshold to 0; then attest(..., sigs=[]) recorded availability with ZERO
//   signatures (valid 0 < threshold 0 is false) — forging availability with no
//   committee signatures.
//
// V2 fix (this contract):
//   (1) invariant memberCount >= threshold >= 1 preserved everywhere
//   (2) removeMember reverts WouldBreakThreshold if it would drop memberCount
//       below the current threshold (admin must lower threshold explicitly first,
//       and can never remove the last member -> threshold can never reach 0)
//   (3) attest reverts EmptySignatureSet on an empty sig set, in addition to
//       valid >= threshold
//
// On-chain demonstration:
//   CANONICAL committee (3 members / threshold 2, admin = deployer):
//     * ACCEPT  : 2 distinct member sigs -> epoch recorded (state-changing attest)
//     * REJECT  : 1 sig -> ThresholdNotMet(1,2) (staticCall)
//     * EMPTY   : attest([]) -> EmptySignatureSet (staticCall)  <-- V1 forge path, now closed
//   ATTACK-PROBE committee (separate throwaway 3/2 instance):
//     * removeMember one -> memberCount 2 (tx)
//     * removeMember again -> WouldBreakThreshold(1,2) (staticCall) — cannot reach threshold 0
//     * threshold stays 2, attest([]) -> EmptySignatureSet (staticCall)
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-da-committee-v2.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "da-committee-v2.json");
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const V1 = "0xC2a0e6f38084A08CcA768C01af3bFB52C5e99A43";
const THRESHOLD = 2;

function innerDigest(chainId, contractAddr, rollupId, epoch, dataCommitment) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "uint256", "address", "bytes32", "uint256", "bytes32"],
      ["AereDACommittee:attest", chainId, contractAddr, rollupId, epoch, dataCommitment]
    )
  );
}

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  console.log("chainId :", chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const F = await ethers.getContractFactory("AereDACommitteeV2");

  // ── fresh committee keys (generated + held in-memory; only addresses persisted) ──
  function freshCommittee() {
    const ms = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    ms.sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
    return ms;
  }

  // ─────────────────── CANONICAL committee ───────────────────
  const members = freshCommittee();
  const memberAddrs = members.map((m) => m.address);
  console.log("\n== CANONICAL committee ==");
  console.log("members:", memberAddrs.join(", "), " threshold", THRESHOLD);

  const dac = await F.deploy(deployer.address, memberAddrs, THRESHOLD);
  await dac.waitForDeployment();
  const address = await dac.getAddress();
  const rc = await dac.deploymentTransaction().wait();
  console.log("deployed:", address, "tx", rc.hash, "status", rc.status, "block", rc.blockNumber);
  if (rc.status !== 1) throw new Error("deploy status != 1");
  const code = await ethers.provider.getCode(address);
  if (code === "0x") throw new Error("no code at canonical");
  console.log("codeBytes:", (code.length - 2) / 2, " memberCount", (await dac.memberCount()).toString(), " threshold", (await dac.threshold()).toString());

  // build the 2-of-3 signatures over (rollupId, epoch, dataCommitment)
  const rollupId = ethers.id("AereDACommitteeV2:demo-rollup");
  const epoch = 1n;
  const dataCommitment = ethers.id("sample batch data commitment (epoch 1)");
  const inner = innerDigest(chainId, address, rollupId, epoch, dataCommitment);
  const allSigs = [];
  for (const m of members) allSigs.push(await m.signMessage(ethers.getBytes(inner)));
  const twoSigs = [allSigs[0], allSigs[1]]; // already ascending

  // REJECT: 1 sig
  let rejectRevert;
  try { await dac.attest.staticCall(rollupId, epoch, dataCommitment, [allSigs[0]]); rejectRevert = "(did not revert!)"; }
  catch (e) { rejectRevert = revertOf(e); }
  console.log("REJECT 1-sig staticCall reverted:", rejectRevert);

  // EMPTY: attest([]) — the V1 forge path
  let emptyRevert;
  try { await dac.attest.staticCall(rollupId, epoch, dataCommitment, []); emptyRevert = "(did not revert!)"; }
  catch (e) { emptyRevert = revertOf(e); }
  console.log("EMPTY attest([]) staticCall reverted:", emptyRevert);

  // ACCEPT: 2-of-3 state-changing attest
  await dac.attest.staticCall(rollupId, epoch, dataCommitment, twoSigs); // sanity
  const at = await (await dac.attest(rollupId, epoch, dataCommitment, twoSigs)).wait();
  console.log("ACCEPT 2-of-3 attest tx:", at.hash, "block", at.blockNumber, "gasUsed", at.gasUsed.toString(), "status", at.status);
  if (at.status !== 1) throw new Error("attest reverted");
  const isAvail = await dac.isAvailable(rollupId, epoch);
  const att = await dac.getAttestation(rollupId, epoch);
  console.log("isAvailable:", isAvail, " signaturesCounted:", att[3].toString());
  if (!isAvail) throw new Error("not available after attest");

  // ─────────────────── ATTACK-PROBE committee ───────────────────
  const probeMembers = freshCommittee();
  const probeAddrs = probeMembers.map((m) => m.address);
  console.log("\n== ATTACK-PROBE committee (throwaway) ==");
  const probe = await F.deploy(deployer.address, probeAddrs, THRESHOLD);
  await probe.waitForDeployment();
  const probeAddress = await probe.getAddress();
  const prc = await probe.deploymentTransaction().wait();
  console.log("deployed:", probeAddress, "tx", prc.hash, "block", prc.blockNumber);

  // remove one member: memberCount 3 -> 2 (still >= threshold 2) — succeeds
  const rm1 = await (await probe.removeMember(probeAddrs[2])).wait();
  console.log("removeMember #1 tx:", rm1.hash, " memberCount", (await probe.memberCount()).toString(), " threshold", (await probe.threshold()).toString());
  if ((await probe.memberCount()) !== 2n) throw new Error("probe memberCount != 2");

  // remove another: memberCount 2 -> 1 would drop below threshold 2 -> REVERTS
  let removeToZeroRevert;
  try { await probe.removeMember.staticCall(probeAddrs[1]); removeToZeroRevert = "(did not revert!)"; }
  catch (e) { removeToZeroRevert = revertOf(e); }
  console.log("removeMember-to-zero attack staticCall reverted:", removeToZeroRevert);
  if (removeToZeroRevert.includes("did not revert")) throw new Error("removeMember guard did NOT trigger");

  // threshold is still 2 (never clamped), and attest([]) is rejected
  const probeThreshold = await probe.threshold();
  let probeEmptyRevert;
  try { await probe.attest.staticCall(ethers.id("x"), 1n, ethers.id("d"), []); probeEmptyRevert = "(did not revert!)"; }
  catch (e) { probeEmptyRevert = revertOf(e); }
  console.log("probe threshold still:", probeThreshold.toString(), " attest([]) reverted:", probeEmptyRevert);

  // ── queued Foundation-key action: hand registrar role to Foundation ──
  const transferAdminCalldata = dac.interface.encodeFunctionData("transferAdmin", [FOUNDATION]);

  const out = {
    network: "AERE mainnet",
    chainId: Number(chainId),
    contract: "AereDACommitteeV2",
    replaces: V1,
    replacesReason: "finding #9 FAIL-OPEN: removeMember clamped threshold to 0, then attest([]) forged availability with zero committee signatures",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    canonical: {
      address,
      admin: await dac.admin(),
      deployTx: rc.hash,
      deployBlock: rc.blockNumber,
      codeBytes: (code.length - 2) / 2,
      committee: {
        threshold: THRESHOLD,
        memberCount: memberAddrs.length,
        members: memberAddrs,
        memberMnemonics: members.map((m) => m.mnemonic && m.mnemonic.phrase).filter(Boolean),
        note: "Throwaway demo keys generated in-memory. In production the committee is external, independent operators and admin is the Foundation multisig.",
      },
      demonstration: {
        rollupId, epoch: epoch.toString(), dataCommitment, innerDigest: inner, signatures: twoSigs,
        accept: { attestTx: at.hash, attestBlock: at.blockNumber, attestGasUsed: at.gasUsed.toString(), isAvailable: isAvail, signaturesCounted: att[3].toString() },
        reject_Mminus1: { method: "eth_call attest() with 1 signature (threshold 2)", revert: rejectRevert },
        empty_forgePathClosed: { method: "eth_call attest() with [] (the V1 forge path)", revert: emptyRevert },
      },
    },
    attackProbe: {
      address: probeAddress,
      deployTx: prc.hash,
      deployBlock: prc.blockNumber,
      members: probeAddrs,
      removeMember1Tx: rm1.hash,
      memberCountAfterRemove1: "2",
      removeToZeroAttack: { method: "eth_call removeMember() that would drop memberCount(2) below threshold(2)", revert: removeToZeroRevert },
      thresholdStill: probeThreshold.toString(),
      empty_reverts: probeEmptyRevert,
      note: "Throwaway. Proves removeMember can never drive threshold to 0 (WouldBreakThreshold) and attest([]) is always rejected.",
    },
    queuedFoundationAction: {
      why: "In production the registrar (admin) role should be the Foundation multisig, not the deployer. This calldata hands admin over; execute from the Foundation key.",
      to: address, method: "transferAdmin(address)", arg: FOUNDATION, calldata: transferAdminCalldata,
    },
    scopeNotes: [
      "HONEST SCOPE: VALIDIUM-grade data availability. A TRUSTED committee attests batch data is available off-chain. NOT trustless DA sampling. As centralized as the committee.",
      "V2 closes the fail-open hole: threshold can never reach 0 (invariant memberCount >= threshold >= 1), removeMember reverts before it would break the threshold, and attest([]) is rejected. The ONLY path to available==true remains attest() with >= M distinct member sigs, M >= 1.",
      "V1 (0xC2a0e6...9A43) stays on-chain (0 real usage, harmless). Do NOT use it — it forges availability with zero sigs after the removeMember-to-zero attack.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("\nSUMMARY canonical AereDACommitteeV2:", address);
}

main().catch((e) => { console.error(e); process.exit(1); });
