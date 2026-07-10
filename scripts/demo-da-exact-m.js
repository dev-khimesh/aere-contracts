// demo-da-exact-m.js
//
// Supplemental on-chain demonstration for the already-deployed AereDACommittee:
// proves the 2-of-3 threshold CRISPLY on a fresh epoch:
//   * EXACTLY M (2 of 3) distinct member sigs -> available == true
//   * M-1 (1 sig) -> reverts with the decoded custom error ThresholdNotMet(1, 2)
//
// Reads the deployed address + committee mnemonics from deployments/da-committee.json.
//
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/demo-da-exact-m.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const IN = path.join(__dirname, "..", "deployments", "da-committee.json");

function innerDigest(chainId, contractAddr, rollupId, epoch, dataCommitment) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "uint256", "address", "bytes32", "uint256", "bytes32"],
      ["AereDACommittee:attest", chainId, contractAddr, rollupId, epoch, dataCommitment]
    )
  );
}

async function main() {
  const j = JSON.parse(fs.readFileSync(IN, "utf8"));
  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  const dac = await ethers.getContractAt("AereDACommittee", j.address);

  let members = j.committee.memberMnemonics.map((mn) => ethers.Wallet.fromPhrase(mn));
  members.sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));

  const rollupId = ethers.id("AereDACommittee:demo-rollup");
  const epoch = 2n;
  const dataCommitment = ethers.id("sample batch data commitment (epoch 2, exactly-M)");
  const inner = innerDigest(chainId, j.address, rollupId, epoch, dataCommitment);

  const sigAll = [];
  for (const m of members) sigAll.push(await m.signMessage(ethers.getBytes(inner)));
  const twoSigs = [sigAll[0], sigAll[1]]; // exactly M=2 distinct, ascending
  const oneSig = [sigAll[0]]; // M-1

  // ---- M-1 reject, decode the custom error ----
  let decoded = "(did not revert)";
  try {
    await dac.attest.staticCall(rollupId, epoch, dataCommitment, oneSig);
  } catch (e) {
    const data = e.data || (e.info && e.info.error && e.info.error.data) || (e.error && e.error.data);
    try {
      const parsed = dac.interface.parseError(data);
      decoded = `${parsed.name}(${parsed.args.map((x) => x.toString()).join(", ")})`;
    } catch (_) {
      decoded = e.shortMessage || e.message;
    }
  }
  console.log("REJECT M-1 (1 of 3) ->", decoded);

  // ---- exactly-M accept ----
  const already = await dac.isAvailable(rollupId, epoch);
  let attestTx, attestGas, attestBlock;
  if (!already) {
    await dac.attest.staticCall(rollupId, epoch, dataCommitment, twoSigs); // sanity
    const tx = await dac.attest(rollupId, epoch, dataCommitment, twoSigs);
    const rc = await tx.wait();
    attestTx = rc.hash; attestGas = rc.gasUsed.toString(); attestBlock = rc.blockNumber;
    console.log("ACCEPT exactly-2-of-3 attest tx:", rc.hash, "block", rc.blockNumber, "gasUsed", attestGas, "status", rc.status);
  } else {
    console.log("epoch 2 already available - skipping (idempotent)");
  }
  const att = await dac.getAttestation(rollupId, epoch);
  console.log("epoch2 isAvailable:", att[0], " signaturesCounted:", att[3].toString());
  if (!att[0]) throw new Error("epoch 2 not available after exactly-M attest");

  // persist the exact-M evidence into the JSON
  j.demonstration.acceptExactlyM = {
    epoch: epoch.toString(),
    dataCommitment,
    signaturesSubmitted: 2,
    signatures: twoSigs,
    attestTx: attestTx || "(already recorded)",
    attestBlock,
    attestGasUsed: attestGas,
    isAvailable: att[0],
    signaturesCounted: att[3].toString(),
  };
  j.demonstration.reject_Mminus1.decodedError = decoded;
  fs.writeFileSync(IN, JSON.stringify(j, null, 2));
  console.log("updated", IN);
}

main().catch((e) => { console.error(e); process.exit(1); });
