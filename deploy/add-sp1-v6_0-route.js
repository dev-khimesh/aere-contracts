// Deploy SP1VerifierGroth16 v6.0.0, addRoute to gateway, register Fibonacci program,
// submit canonical v6.0.0 Fibonacci fixture proof end-to-end through AereProofRegistry v2.

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const SP1_GATEWAY = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";
const REGISTRY    = "0x0A9b09677DbE995ACfC0A28F0033e68F068517Ee";

// Canonical v6.0.0 SP1 Groth16 Fibonacci fixture from sp1-contracts test/SP1VerifierGroth16V6.sol
const FIB_VKEY = "0x004a55ed3c7a07d0233a027278a8b7ff8681ffbd5d1ec4795c18966f6e693090";
const FIB_PUBLIC_VALUES = "0x00000000000000000000000000000000000000000000000000000000000000140000000000000000000000000000000000000000000000000000000000001a6d0000000000000000000000000000000000000000000000000000000000002ac2";
const FIB_PROOF = "0x0e78f4db0000000000000000000000000000000000000000000000000000000000000000008cd56e10c2fe24795cff1e1d1f40d3a324528d315674da45d26afb376e867000000000000000000000000000000000000000000000000000000000000000001e2e0ff3f06238b1a0f13c92e9e6dc64bd103006ab92764445220fecc884ac6f2c7c5c82d3914e85262103f1e262b35d8d3c1e513672ef8482861f21241a8618031f773e85f625d0d3dd3f24b5dcc8489de1b12f38921c7fe55bc2b6d9abc6e716ed0979ff2668a4d50b2f2af2d0513a008e21823a93a19ce53287206191b5e71206f6bd7829711609fa90159683133d43d5e7ca12fb42d99bfd84d0961c02282dea228329dc9f774d214eb74f5c583e63035a9e6b7aae3b5c1f9e6b8929deca2d494130d03ce620238c428eb75c605aff699b779d51b21e93065ffda48c7e5b0c188f0e786e474cbf2263fb9fe2b9260fb4b08332b7ab331fc3f4f9b247a393";

async function main() {
  // 1) Deploy SP1VerifierGroth16 v6.0.0
  console.log("=== Deploy SP1VerifierGroth16 v6.0.0 ===");
  const SP1V60 = await hre.ethers.getContractFactory("contracts/zkverify/v6_0/SP1VerifierGroth16.sol:SP1Verifier");
  const v60 = await SP1V60.deploy();
  await v60.waitForDeployment();
  const v60Addr = await v60.getAddress();
  console.log(`addr: ${v60Addr}`);
  console.log(`VER:  ${await v60.VERSION()}`);
  console.log(`HASH: ${await v60.VERIFIER_HASH()}\n`);

  // 2) addRoute to gateway
  console.log("=== Gateway.addRoute(v6.0.0) ===");
  const gw = await hre.ethers.getContractAt("SP1VerifierGateway", SP1_GATEWAY);
  let tx = await gw.addRoute(v60Addr);
  await tx.wait();
  console.log(`route added: tx ${tx.hash}\n`);

  // 3) Register Fibonacci program
  console.log("=== Register Fibonacci program ===");
  const reg = await hre.ethers.getContractAt("AereProofRegistry", REGISTRY);
  tx = await reg.registerSP1Program(
    FIB_VKEY,
    "SP1 Fibonacci (canonical)",
    "https://github.com/succinctlabs/sp1-contracts/blob/main/contracts/test/SP1VerifierGroth16V6.sol"
  );
  await tx.wait();
  console.log(`registered: tx ${tx.hash}\n`);

  // 4) Dry-run verifier
  console.log("=== Dry-run verify through gateway ===");
  await gw.verifyProof.staticCall(FIB_VKEY, FIB_PUBLIC_VALUES, FIB_PROOF);
  console.log("✅ Gateway routes Fibonacci proof to v6.0.0 verifier — accepted\n");

  // 5) Submit via AereProofRegistry
  console.log("=== submitSP1Proof on AereProofRegistry v2 ===");
  tx = await reg.submitSP1Proof(
    FIB_VKEY, FIB_PUBLIC_VALUES, FIB_PROOF,
    "SP1 v6.0.0 Fibonacci: proves fib(20)=6765, fib(21)=10946. First proof on AereProofRegistry v2, routed through SP1VerifierGateway → v6.0.0 verifier."
  );
  const rc = await tx.wait();
  console.log(`tx: ${tx.hash}  block: ${rc.blockNumber}  gas: ${rc.gasUsed}`);
  const ev = rc.logs.map(l => { try { return reg.interface.parseLog(l); } catch { return null; } }).find(p => p && p.name === "ProofVerified");
  console.log(`ProofVerified id=${ev.args.id} programKey=${ev.args.programKey} system=${ev.args.system}`);
  console.log(`registry.proofCount = ${await reg.proofCount()}`);
  console.log("\n✅ Full pipeline working: gateway → v6.0.0 verifier → AereProofRegistry v2 → on-chain attestation.");

  // Update deployment JSON to include v6.0.0
  const deployPath = path.join(__dirname, "..", "deployments", "zkverify-stack-v2.json");
  const d = JSON.parse(fs.readFileSync(deployPath));
  d.sp1.groth16Verifier_v6_0_0 = v60Addr;
  d.sp1.groth16VerifierHash_v6_0_0 = await v60.VERIFIER_HASH();
  d.firstProof = {
    registry: REGISTRY,
    id: ev.args.id.toString(),
    txHash: tx.hash,
    block: rc.blockNumber,
    description: "SP1 v6.0.0 Fibonacci canonical fixture, routed through gateway."
  };
  fs.writeFileSync(deployPath, JSON.stringify(d, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
