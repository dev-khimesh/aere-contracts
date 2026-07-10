// Submit the canonical SP1 Fibonacci Groth16 fixture proof to AereProofRegistry on chain 2800.
// If the SP1Verifier deploy is real, this transaction succeeds and emits ProofVerified.
// If the verifier math is broken, the call reverts.
//
// Fixture source: https://github.com/succinctlabs/sp1-contracts (test/SP1VerifierGroth16.t.sol)
// What it proves: fib(20) = 6765, fib(21) = 10946

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const PROGRAM_VKEY = "0x00562c19b1948ce8f360ee32da6b8e18b504b7d197d522085d3e74c072e0ff7d";
const PUBLIC_VALUES = "0x00000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000001a6d0000000000000000000000000000000000000000000000000000000000002ac2";
const PROOF_VALID = "0x11b6a09d15c0a8f6b56f8226262eccb0d78ab7946001762a2a9117b0ce6626ee0f15338a164391b8e4af70b9ad5f80df72a2fd42038afc66190edd82bf1f0d752ce22ab208f5de7a1c73d97f82e989add997eca2e95af1716a5d9c03cbcec2bb477aa06d00b7de11d8465f44fc1073d49a2809a57d31ad543a3602be355ea05aedf894aa0839ad0113478bf84a25faff25306a84185c20d1320772e4769d993832626f081e432d60d8f4cb6f82f8835872aa0c3183ffe09f67d365951722c1a3debd6ae90c31023395fe16b29c3a01524447de9e22aa670c6a7cd880281ba14c642a601b0530706caf4af3644ff20a785ac0e499321f08cfc96cee48b64bfa08925ec27c";
const DESCRIPTION = "SP1 v4.0.0-rc.3 Fibonacci fixture: proves fib(20)=6765, fib(21)=10946. Canonical proof from sp1-contracts test suite.";

async function main() {
  const stack = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "zkverify-stack.json")));
  console.log(`SP1Verifier:        ${stack.sp1Verifier}`);
  console.log(`AereProofRegistry:  ${stack.aereProofRegistry}`);

  const [signer] = await hre.ethers.getSigners();
  console.log(`Submitter:          ${signer.address}`);

  // First call verifier directly — view function, reverts on invalid.
  console.log("\n=== Step 1: verifier dry-run (verifyProof view call) ===");
  const verifier = await hre.ethers.getContractAt("contracts/zkverify/v4/SP1VerifierGroth16.sol:SP1Verifier", stack.sp1Verifier);
  try {
    await verifier.verifyProof.staticCall(PROGRAM_VKEY, PUBLIC_VALUES, PROOF_VALID);
    console.log("✅ Verifier accepts the fixture proof (no revert).");
  } catch (e) {
    console.error("❌ Verifier rejected the fixture:", e.shortMessage || e.message);
    process.exit(1);
  }

  // Now submit via the registry (state-changing tx — permanent record).
  console.log("\n=== Step 2: submitProof on AereProofRegistry ===");
  const registry = await hre.ethers.getContractAt("AereProofRegistry", stack.aereProofRegistry);
  const tx = await registry.submitProof(PROGRAM_VKEY, PUBLIC_VALUES, PROOF_VALID, DESCRIPTION);
  console.log(`tx hash: ${tx.hash}`);
  const receipt = await tx.wait();
  console.log(`mined in block ${receipt.blockNumber}, gas used: ${receipt.gasUsed}`);

  const event = receipt.logs
    .map(l => { try { return registry.interface.parseLog(l); } catch { return null; } })
    .find(p => p && p.name === "ProofVerified");
  if (!event) { console.error("❌ no ProofVerified event"); process.exit(1); }

  console.log("\n=== ProofVerified event ===");
  console.log(`  id:                  ${event.args.id}`);
  console.log(`  submitter:           ${event.args.submitter}`);
  console.log(`  programVKey:         ${event.args.programVKey}`);
  console.log(`  publicValuesDigest:  ${event.args.publicValuesDigest}`);
  console.log(`  description:         ${event.args.description}`);

  const newCount = await registry.proofCount();
  console.log(`\nRegistry proofCount now: ${newCount}`);
  console.log("\n✅ End-to-end SP1 proof verification on AERE chain 2800 — confirmed real.");
}

main().catch(e => { console.error(e); process.exit(1); });
