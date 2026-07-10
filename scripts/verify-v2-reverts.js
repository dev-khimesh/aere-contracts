// verify-v2-reverts.js
//
// Decodes the RAW revert data of each V2 guard via eth_call against the LIVE
// mainnet contracts, proving the correct custom error fires (not some unrelated
// revert). Read-only: no state changes, no txs.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/verify-v2-reverts.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const DAC_JSON = path.join(__dirname, "..", "deployments", "da-committee-v2.json");
const SI_CANON = "0x86430e5D743787cA0b074a7ec69AF84840E7485C";
const SI_6S_DEMO = "0xaDb206634622bEe926879Ae10ee03C7a1e198E38"; // has claim0 matured+uncancelled

function extractRevertData(e) {
  return e.data
    || (e.info && e.info.error && e.info.error.data)
    || (e.error && e.error.data)
    || (e.value && e.value.data)
    || null;
}

async function decodeRevert(iface, provider, to, data, label) {
  try {
    await provider.call({ to, data });
    console.log(`  ${label}: DID NOT REVERT (!)`);
    return "(did not revert)";
  } catch (e) {
    const rd = extractRevertData(e);
    if (!rd || rd === "0x") { console.log(`  ${label}: reverted, no data (${e.shortMessage || e.message})`); return "revert(no data)"; }
    try {
      const parsed = iface.parseError(rd);
      const argstr = parsed.args.map((a) => a.toString()).join(", ");
      const out = `${parsed.name}(${argstr})`;
      console.log(`  ${label}: ${out}   [selector ${rd.slice(0, 10)}]`);
      return out;
    } catch (_) {
      console.log(`  ${label}: undecodable revert data ${rd.slice(0, 10)}`);
      return `raw ${rd.slice(0, 10)}`;
    }
  }
}

async function main() {
  const provider = ethers.provider;
  const net = await provider.getNetwork();
  console.log("chainId:", net.chainId.toString());

  const results = {};

  // ───────── AereDACommitteeV2 ─────────
  const dacDep = JSON.parse(fs.readFileSync(DAC_JSON, "utf8"));
  const DAC = dacDep.canonical.address;
  const PROBE = dacDep.attackProbe.address;
  const dac = await ethers.getContractAt("AereDACommitteeV2", DAC);
  const iface = dac.interface;
  console.log("\nAereDACommitteeV2 canonical:", DAC, " probe:", PROBE);

  const rollupId = dacDep.canonical.demonstration.rollupId;
  const epoch = BigInt(dacDep.canonical.demonstration.epoch);
  const dc = dacDep.canonical.demonstration.dataCommitment;

  // EMPTY -> EmptySignatureSet
  results.EMPTY = await decodeRevert(iface, provider, DAC,
    iface.encodeFunctionData("attest", [rollupId, epoch, dc, []]), "attest([]) canonical");

  // 1-sig -> ThresholdNotMet(1,2). Reconstruct a member sig from a stored mnemonic.
  const mnemonics = dacDep.canonical.committee.memberMnemonics || [];
  if (mnemonics.length) {
    const m0 = ethers.Wallet.fromPhrase(mnemonics[0]);
    // digest over a FRESH epoch so we don't collide with the recorded epoch 1
    const freshEpoch = 999n;
    const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "uint256", "address", "bytes32", "uint256", "bytes32"],
      ["AereDACommittee:attest", net.chainId, DAC, rollupId, freshEpoch, dc]));
    const sig = await m0.signMessage(ethers.getBytes(inner));
    results.ONE_SIG = await decodeRevert(iface, provider, DAC,
      iface.encodeFunctionData("attest", [rollupId, freshEpoch, dc, [sig]]), "attest([1 member sig]) canonical");
  } else {
    console.log("  (no mnemonics persisted; skipping 1-sig decode)");
  }

  // removeMember-to-zero on the probe (memberCount 2, threshold 2) -> WouldBreakThreshold(1,2)
  const probe = await ethers.getContractAt("AereDACommitteeV2", PROBE);
  const probeMembers = dacDep.attackProbe.members;
  const admin = dacDep.deployer;
  results.REMOVE_TO_ZERO = await decodeRevert(iface, provider, PROBE,
    iface.encodeFunctionData("removeMember", [probeMembers[1]]), "removeMember (probe, would break threshold)", );
  // note: onlyAdmin — call from admin via `from`
  try {
    await provider.call({ to: PROBE, from: admin, data: iface.encodeFunctionData("removeMember", [probeMembers[1]]) });
    console.log("  removeMember(from=admin): DID NOT REVERT (!)");
  } catch (e) {
    const rd = extractRevertData(e);
    if (rd && rd !== "0x") { try { const p = iface.parseError(rd); results.REMOVE_TO_ZERO = `${p.name}(${p.args.map(a=>a.toString()).join(", ")})`; console.log("  removeMember(from=admin):", results.REMOVE_TO_ZERO, "[selector", rd.slice(0,10)+"]"); } catch(_){} }
  }

  // ───────── AereSlashingInsuranceV2 ─────────
  const si = await ethers.getContractAt("AereSlashingInsuranceV2", SI_CANON);
  const siface = si.interface;
  console.log("\nAereSlashingInsuranceV2 canonical:", SI_CANON);

  // NoClaim on a nonexistent claim (canonical) -> NoClaim
  results.NO_CLAIM = await decodeRevert(siface, provider, SI_CANON,
    siface.encodeFunctionData("executeCoverage", [999999]), "executeCoverage(nonexistent) canonical");

  // ClaimMatured on the 6s demo's matured, un-cancelled claim0 -> ClaimMatured(readyAt)
  const demo6 = await ethers.getContractAt("AereSlashingInsuranceV2", SI_6S_DEMO);
  const c0 = await demo6.claims(0);
  if (c0.exists) {
    results.CLAIM_MATURED = await decodeRevert(siface, provider, SI_6S_DEMO,
      siface.encodeFunctionData("cancelCoverage", [0, "grief"]), "cancelCoverage(matured claim0) 6s-demo");
  } else {
    console.log("  (6s-demo claim0 not present; skipping ClaimMatured decode here)");
  }

  console.log("\nDECODED RESULTS:", JSON.stringify(results, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
