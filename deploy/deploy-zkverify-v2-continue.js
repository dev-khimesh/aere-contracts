// Continuation deploy — SP1 stack already deployed.
// Deploys RiscZeroGroth16Verifier + Router + AereProofRegistry v2.

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

// Already deployed:
const SP1_GROTH16  = "0xb5456d48bFdA70635c13b6CBE1Ad0310Dc0171aD";
const SP1_PLONK    = "0x24a7a85E6D9A2b120F2730880bE7283dFB14d29B";
const SP1_GATEWAY  = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  console.log(`Deployer: ${deployer.address}\n`);

  // Read ControlID constants from source (hex"..." form).
  const src = fs.readFileSync(path.join(__dirname, "..", "contracts", "zkverify", "risczero", "ControlID.sol"), "utf8");
  const CONTROL_ROOT = "0x" + src.match(/CONTROL_ROOT\s*=\s*hex"([0-9a-fA-F]+)"/)[1];
  const BN254_CONTROL_ID = "0x" + src.match(/BN254_CONTROL_ID\s*=\s*hex"([0-9a-fA-F]+)"/)[1];
  console.log(`CONTROL_ROOT:     ${CONTROL_ROOT}`);
  console.log(`BN254_CONTROL_ID: ${BN254_CONTROL_ID}\n`);

  // 5) RiscZeroGroth16Verifier
  console.log("=== RiscZeroGroth16Verifier ===");
  const R0Verifier = await hre.ethers.getContractFactory("RiscZeroGroth16Verifier");
  const r0Verifier = await R0Verifier.deploy(CONTROL_ROOT, BN254_CONTROL_ID);
  await r0Verifier.waitForDeployment();
  const r0VerifierAddr = await r0Verifier.getAddress();
  const r0Selector = await r0Verifier.SELECTOR();
  console.log(`addr:    ${r0VerifierAddr}`);
  console.log(`SELECTOR: ${r0Selector}\n`);

  // 6) RiscZeroVerifierRouter
  console.log("=== RiscZeroVerifierRouter ===");
  const R0Router = await hre.ethers.getContractFactory("RiscZeroVerifierRouter");
  const r0Router = await R0Router.deploy(deployer.address);
  await r0Router.waitForDeployment();
  const r0RouterAddr = await r0Router.getAddress();
  console.log(`addr:  ${r0RouterAddr}\n`);

  // 7) addVerifier
  console.log("=== router.addVerifier ===");
  let tx = await r0Router.addVerifier(r0Selector, r0VerifierAddr);
  await tx.wait();
  console.log(`registered: tx ${tx.hash}\n`);

  // 8) AereProofRegistry v2
  console.log("=== AereProofRegistry v2 ===");
  const Registry = await hre.ethers.getContractFactory("AereProofRegistry");
  const registry = await Registry.deploy(SP1_GATEWAY, r0RouterAddr);
  await registry.waitForDeployment();
  const registryAddr = await registry.getAddress();
  console.log(`addr:        ${registryAddr}`);
  console.log(`sp1Gateway:  ${await registry.sp1Gateway()}`);
  console.log(`risc0Router: ${await registry.risc0Router()}`);
  console.log(`owner:       ${await registry.owner()}\n`);

  // Read SP1 verifier hashes for the record
  const sp1G = await hre.ethers.getContractAt("contracts/zkverify/v6/SP1VerifierGroth16.sol:SP1Verifier", SP1_GROTH16);
  const sp1P = await hre.ethers.getContractAt("contracts/zkverify/v6/SP1VerifierPlonk.sol:SP1Verifier", SP1_PLONK);

  const net = await hre.ethers.provider.getNetwork();
  const out = {
    chainId: Number(net.chainId),
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    block: await hre.ethers.provider.getBlockNumber(),
    sp1: {
      version: "v6.1.0",
      groth16Verifier: SP1_GROTH16,
      groth16VerifierHash: await sp1G.VERIFIER_HASH(),
      plonkVerifier: SP1_PLONK,
      plonkVerifierHash: await sp1P.VERIFIER_HASH(),
      gateway: SP1_GATEWAY,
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
    note: "Legacy v4 retained for historical proof #0 (SP1 Fibonacci fixture, May 31 2026). Production traffic uses v6.1.0 gateway.",
  };
  const outPath = path.join(__dirname, "..", "deployments", "zkverify-stack-v2.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`Deployment record: ${outPath}`);
  console.log(JSON.stringify(out, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
