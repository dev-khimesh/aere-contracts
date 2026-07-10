// Deploy Tier 1.14 — SP1 zkVerifier stack
// 1) SP1Verifier (canonical sp1-contracts v4.0.0-rc.3, real Groth16 math)
// 2) AereProofRegistry (wrapping the verifier with event-emitting submitProof())
//
// Output: writes addresses to deployments/zkverify-stack.json so SDK + website pick them up.

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const net = await hre.ethers.provider.getNetwork();
  console.log(`Network: ${net.name} (chainId=${net.chainId})`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Balance:  ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(deployer.address))} AERE`);

  // 1) Deploy the canonical SP1Verifier (Groth16-backed, v4.0.0-rc.3).
  console.log("\n=== Deploying SP1Verifier (canonical v4.0.0-rc.3) ===");
  const SP1Verifier = await hre.ethers.getContractFactory("contracts/zkverify/v4/SP1VerifierGroth16.sol:SP1Verifier");
  const sp1Verifier = await SP1Verifier.deploy();
  await sp1Verifier.waitForDeployment();
  const sp1Addr = await sp1Verifier.getAddress();
  const version = await sp1Verifier.VERSION();
  const verifierHash = await sp1Verifier.VERIFIER_HASH();
  console.log(`SP1Verifier deployed at:      ${sp1Addr}`);
  console.log(`SP1Verifier.VERSION():        ${version}`);
  console.log(`SP1Verifier.VERIFIER_HASH():  ${verifierHash}`);

  // 2) Deploy AereProofRegistry wrapping the SP1 verifier.
  console.log("\n=== Deploying AereProofRegistry ===");
  const AereProofRegistry = await hre.ethers.getContractFactory("AereProofRegistry");
  const registry = await AereProofRegistry.deploy(sp1Addr);
  await registry.waitForDeployment();
  const registryAddr = await registry.getAddress();
  console.log(`AereProofRegistry deployed at: ${registryAddr}`);
  console.log(`AereProofRegistry.verifier():  ${await registry.verifier()}`);
  console.log(`AereProofRegistry.proofCount(): ${await registry.proofCount()}`);

  // Persist to deployments JSON.
  const out = {
    chainId: Number(net.chainId),
    foundation: FOUNDATION,
    sp1Verifier: sp1Addr,
    sp1VerifierVersion: version,
    sp1VerifierHash: verifierHash,
    aereProofRegistry: registryAddr,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    block: await hre.ethers.provider.getBlockNumber(),
  };

  const deployDir = path.join(__dirname, "..", "deployments");
  if (!fs.existsSync(deployDir)) fs.mkdirSync(deployDir);
  const outPath = path.join(deployDir, "zkverify-stack.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nDeployment record written to: ${outPath}`);
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
