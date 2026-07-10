// Deploy Tier 1.14 v2 — Full zkVerifier stack
//
// SP1 stack (v6.1.0 — current production, per Succinct Labs docs):
//   1) SP1VerifierGroth16 (concrete verifier)
//   2) SP1VerifierPlonk   (concrete verifier — alt proof system, no per-circuit trusted setup)
//   3) SP1VerifierGateway × 2 — one for Groth16 selectors, one for Plonk
//   4) addRoute concrete verifiers into the matching gateway
//
// RISC Zero stack (latest from risc0/risc0-ethereum main):
//   5) RiscZeroGroth16Verifier
//   6) RiscZeroVerifierRouter — registry of verifiers keyed by selector
//   7) router.addVerifier(selector, verifier)
//
// AERE registry:
//   8) AereProofRegistry — routes proof.submit through sp1Gateway + risc0Router
//
// Result: dApps integrate against the gateways (long-lived addresses). Future SP1/R0 verifier
// versions plug in by calling addRoute — no migration of AereProofRegistry needed.

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const FOUNDATION_DEPLOYER = "0xE04587e0c6da6a30a24EFe7d59701A2BfFb706d9"; // signer

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const net = await hre.ethers.provider.getNetwork();
  console.log(`Network: chainId=${net.chainId}`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Balance: ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(deployer.address))} AERE\n`);

  // 1) SP1VerifierGroth16 v6.1.0
  console.log("=== 1) SP1VerifierGroth16 (v6.1.0) ===");
  const SP1Groth16 = await hre.ethers.getContractFactory("contracts/zkverify/v6/SP1VerifierGroth16.sol:SP1Verifier");
  const sp1Groth16 = await SP1Groth16.deploy();
  await sp1Groth16.waitForDeployment();
  const sp1Groth16Addr = await sp1Groth16.getAddress();
  console.log(`addr:   ${sp1Groth16Addr}`);
  console.log(`VER:    ${await sp1Groth16.VERSION()}`);
  console.log(`HASH:   ${await sp1Groth16.VERIFIER_HASH()}\n`);

  // 2) SP1VerifierPlonk v6.1.0
  console.log("=== 2) SP1VerifierPlonk (v6.1.0) ===");
  const SP1Plonk = await hre.ethers.getContractFactory("contracts/zkverify/v6/SP1VerifierPlonk.sol:SP1Verifier");
  const sp1Plonk = await SP1Plonk.deploy();
  await sp1Plonk.waitForDeployment();
  const sp1PlonkAddr = await sp1Plonk.getAddress();
  console.log(`addr:   ${sp1PlonkAddr}`);
  console.log(`VER:    ${await sp1Plonk.VERSION()}`);
  console.log(`HASH:   ${await sp1Plonk.VERIFIER_HASH()}\n`);

  // 3) SP1VerifierGateway (single gateway routes both selectors)
  console.log("=== 3) SP1VerifierGateway ===");
  const Gateway = await hre.ethers.getContractFactory("SP1VerifierGateway");
  const sp1Gateway = await Gateway.deploy(deployer.address);
  await sp1Gateway.waitForDeployment();
  const sp1GatewayAddr = await sp1Gateway.getAddress();
  console.log(`addr:   ${sp1GatewayAddr}`);
  console.log(`owner:  ${await sp1Gateway.owner()}\n`);

  // 4) addRoute Groth16 + Plonk
  console.log("=== 4) addRoute Groth16 + Plonk into gateway ===");
  let tx = await sp1Gateway.addRoute(sp1Groth16Addr);
  await tx.wait();
  console.log(`Groth16 route added: tx ${tx.hash}`);
  tx = await sp1Gateway.addRoute(sp1PlonkAddr);
  await tx.wait();
  console.log(`Plonk route added:   tx ${tx.hash}\n`);

  // 5) RiscZeroGroth16Verifier
  console.log("=== 5) RiscZeroGroth16Verifier ===");
  const ControlID_module = await hre.ethers.getContractAt(
    ["function CONTROL_ROOT() view returns (bytes32)"],
    "0x0000000000000000000000000000000000000000"
  ).catch(() => null);
  // RiscZeroGroth16Verifier constructor reads ControlID from the linked library.
  // Inspect the artifact to see constructor signature.
  const R0Verifier = await hre.ethers.getContractFactory("RiscZeroGroth16Verifier");
  // Constructor: (bytes32 controlRoot, bytes32 bn254ControlId). Pulled from ControlID.sol.
  const ControlIDLib = require(path.join(__dirname, "..", "artifacts", "contracts", "zkverify", "risczero", "ControlID.sol", "ControlID.json"));
  // ControlID is a library not a contract — its constants are inlined. Read from file.
  const controlIDSrc = fs.readFileSync(path.join(__dirname, "..", "contracts", "zkverify", "risczero", "ControlID.sol"), "utf8");
  const CONTROL_ROOT = controlIDSrc.match(/CONTROL_ROOT\s*=\s*(0x[0-9a-fA-F]+)/)[1];
  const BN254_CONTROL_ID = controlIDSrc.match(/BN254_CONTROL_ID\s*=\s*(0x[0-9a-fA-F]+)/)[1];
  console.log(`CONTROL_ROOT:     ${CONTROL_ROOT}`);
  console.log(`BN254_CONTROL_ID: ${BN254_CONTROL_ID}`);
  const r0Verifier = await R0Verifier.deploy(CONTROL_ROOT, BN254_CONTROL_ID);
  await r0Verifier.waitForDeployment();
  const r0VerifierAddr = await r0Verifier.getAddress();
  console.log(`addr:    ${r0VerifierAddr}`);
  const r0Selector = await r0Verifier.SELECTOR();
  console.log(`SELECTOR: ${r0Selector}\n`);

  // 6) RiscZeroVerifierRouter
  console.log("=== 6) RiscZeroVerifierRouter ===");
  const R0Router = await hre.ethers.getContractFactory("RiscZeroVerifierRouter");
  const r0Router = await R0Router.deploy(deployer.address);
  await r0Router.waitForDeployment();
  const r0RouterAddr = await r0Router.getAddress();
  console.log(`addr:  ${r0RouterAddr}\n`);

  // 7) Register R0 verifier into router
  console.log("=== 7) router.addVerifier(R0 Groth16) ===");
  tx = await r0Router.addVerifier(r0Selector, r0VerifierAddr);
  await tx.wait();
  console.log(`R0 verifier registered: tx ${tx.hash}\n`);

  // 8) AereProofRegistry v2
  console.log("=== 8) AereProofRegistry v2 ===");
  const Registry = await hre.ethers.getContractFactory("AereProofRegistry");
  const registry = await Registry.deploy(sp1GatewayAddr, r0RouterAddr);
  await registry.waitForDeployment();
  const registryAddr = await registry.getAddress();
  console.log(`addr:     ${registryAddr}`);
  console.log(`sp1Gateway: ${await registry.sp1Gateway()}`);
  console.log(`risc0Router: ${await registry.risc0Router()}`);
  console.log(`owner:    ${await registry.owner()}\n`);

  // Persist deployment
  const out = {
    chainId: Number(net.chainId),
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    block: await hre.ethers.provider.getBlockNumber(),
    sp1: {
      version: "v6.1.0",
      groth16Verifier: sp1Groth16Addr,
      groth16VerifierHash: await sp1Groth16.VERIFIER_HASH(),
      plonkVerifier: sp1PlonkAddr,
      plonkVerifierHash: await sp1Plonk.VERIFIER_HASH(),
      gateway: sp1GatewayAddr,
    },
    risc0: {
      groth16Verifier: r0VerifierAddr,
      selector: r0Selector,
      router: r0RouterAddr,
      controlRoot: CONTROL_ROOT,
      bn254ControlId: BN254_CONTROL_ID,
    },
    aereProofRegistry: registryAddr,
    legacy_v4_verifier: "0xE4E53a1eb1f6C40bBD334C191901dbf99BCb8af0",
    legacy_v4_registry: "0xFc4a47a968C9b5bB21573656Cf90e0f8CCB2a651",
  };
  const outPath = path.join(__dirname, "..", "deployments", "zkverify-stack-v2.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`Deployment record: ${outPath}\n`);
  console.log(JSON.stringify(out, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
