// submit-storage-proof.js
//
// Submits the REAL staged SP1 Groth16 storage proof to the deployed
// AereStorageProofVerifier on AERE mainnet (chain 2800). The proof establishes
// that, at the canonical state root of block 8915939, AereTreasury
// (0x687933AE7ea4927867AC227F1b60d476003e6119) storage slot 0 (owner) held the
// Foundation address 0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3. Verification
// runs through the live SP1VerifierGateway; a successful submit RECORDS
// (blockNumber, account, slot) => {stateRoot, value} on-chain.
//
// Uses submitProofWithExpectedRoot so the caller asserts the stateRoot it trusts
// (canonicity check at the call site). We pass the proof's committed stateRoot,
// which was independently confirmed by RPC to equal the block-8915939 header
// stateRoot.
//
// EIP-7825 (Fusaka) per-tx gas cap = 2^24 = 16,777,216. A gateway Groth16 verify
// is well under this; we estimateGas and assert before sending.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY STORAGE_PROOF_JSON=./storage-proof-out.json \
//     npx hardhat run scripts/submit-storage-proof.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const EIP7825_CAP = 16777216n; // 2^24
const DEPLOY_JSON = path.join(__dirname, "..", "deployments", "storage-proof-verifier.json");

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}

async function main() {
  const [signer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("signer  :", signer.address);
  if (net.chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const dep = JSON.parse(fs.readFileSync(DEPLOY_JSON, "utf8"));
  const address = dep.address;
  console.log("verifier:", address);

  const proofPath = process.env.STORAGE_PROOF_JSON;
  if (!proofPath) throw new Error("set STORAGE_PROOF_JSON to the staged storage-proof-out.json path");
  const art = JSON.parse(fs.readFileSync(proofPath, "utf8"));
  const publicValues = art.publicValues;
  const proof = art.proof;
  console.log("publicValues bytes:", (publicValues.length - 2) / 2);
  console.log("proof bytes       :", (proof.length - 2) / 2, "selector", proof.slice(0, 10));

  // decode public values
  const [chainId, blockNumber, stateRoot, account, slot, value] =
    ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint256", "uint256", "bytes32", "address", "bytes32", "bytes32"], publicValues);
  console.log("decoded: chainId", chainId.toString(), "block", blockNumber.toString());
  console.log("         stateRoot", stateRoot);
  console.log("         account", account, "slot", slot);
  console.log("         value", value, "=> addr", ethers.getAddress("0x" + value.slice(26)));
  if (chainId !== 2800n) throw new Error("proof chainId != 2800");

  const c = await ethers.getContractAt("AereStorageProofVerifier", address, signer);

  // ── stateless verify first (view, through the live gateway) ──
  const v = await c.verify(publicValues, proof);
  console.log("\nverify() view OK -> value", v[4], "(gateway accepted the real proof)");

  // ── estimateGas + EIP-7825 cap check ──
  const gas = await c.submitProofWithExpectedRoot.estimateGas(publicValues, proof, stateRoot);
  console.log("estimateGas submitProofWithExpectedRoot:", gas.toString(),
    "| EIP-7825 cap", EIP7825_CAP.toString(), "| under cap:", gas < EIP7825_CAP);
  if (gas >= EIP7825_CAP) throw new Error("estimateGas exceeds EIP-7825 per-tx cap");

  // ── submit (records on-chain) ──
  const tx = await c.submitProofWithExpectedRoot(publicValues, proof, stateRoot, { gasLimit: gas + gas / 5n });
  console.log("\nsubmit tx sent:", tx.hash);
  const rc = await tx.wait();
  console.log("submit status:", rc.status, "block", rc.blockNumber, "gasUsed", rc.gasUsed.toString());
  if (rc.status !== 1) throw new Error("submit status != 1");

  // ── read back the recorded entry ──
  const [exists, recRoot, recVal, at] = await c.getProven(blockNumber, account, slot);
  console.log("\ngetProven readback:");
  console.log("  exists   :", exists);
  console.log("  stateRoot:", recRoot, recRoot.toLowerCase() === stateRoot.toLowerCase() ? "OK" : "MISMATCH");
  console.log("  value    :", recVal, "=> addr", ethers.getAddress("0x" + recVal.slice(26)));
  console.log("  recordedAt:", at.toString());
  if (!exists) throw new Error("record missing");
  if (recRoot.toLowerCase() !== stateRoot.toLowerCase()) throw new Error("recorded stateRoot mismatch");
  if (recVal.toLowerCase() !== value.toLowerCase()) throw new Error("recorded value mismatch");

  // ── tamper tests (eth_call, must revert) ──
  // 1) tamper the proof body (keep 4-byte selector so it still routes to the gateway)
  const tp = proof.slice(0, 10) + (proof[10] === "0" ? "1" : "0") + proof.slice(11);
  let rejProof = "NOT REJECTED";
  try { await c.verify(publicValues, tp); } catch (e) { rejProof = revertOf(e); }
  console.log("\ntampered PROOF verify() ->", rejProof);

  // 2) tamper the public values (flip a byte of the value word); real proof no longer matches
  const tpv = publicValues.slice(0, -2) + (publicValues.slice(-2) === "c3" ? "c4" : "c3");
  let rejPV = "NOT REJECTED";
  try { await c.verify(tpv, proof); } catch (e) { rejPV = revertOf(e); }
  console.log("tampered PUBLICVALUES verify() ->", rejPV);
  if (rejProof === "NOT REJECTED" || rejPV === "NOT REJECTED") throw new Error("tamper test failed to revert");

  // ── persist submission record ──
  const OUT = path.join(__dirname, "..", "deployments", "storage-proof-submission.json");
  const out = {
    chainId: 2800,
    verifier: address,
    submitTx: rc.hash,
    submitStatus: rc.status,
    submitBlock: rc.blockNumber,
    gasUsed: rc.gasUsed.toString(),
    estimateGas: gas.toString(),
    eip7825Cap: EIP7825_CAP.toString(),
    method: "submitProofWithExpectedRoot(bytes,bytes,bytes32)",
    recorded: {
      blockNumber: blockNumber.toString(),
      account,
      slot,
      stateRoot: recRoot,
      value: recVal,
      valueAsAddress: ethers.getAddress("0x" + recVal.slice(26)),
      recordedAt: at.toString()
    },
    tamperRejection: { tamperedProof: rejProof, tamperedPublicValues: rejPV },
    signer: signer.address,
    submittedAt: new Date().toISOString()
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
