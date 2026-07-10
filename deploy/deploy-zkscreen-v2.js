// Redeploy AereZKScreen with the void-gateway integration FIX.
//
// The original AereZKScreen (0xE9da9c…04ee) declared ISp1Verifier.verifyProof
// as `returns (bool)`. The real SP1VerifierGateway returns NOTHING and reverts
// on an invalid proof, so `bool ok = gateway.verifyProof(...)` reverts while
// decoding a bool from empty returndata — even for VALID proofs. SP1_VERIFIER
// is immutable, so the fix requires a fresh deploy. This one uses the corrected
// void interface + try/catch (see AereZKScreen.sol).
//
// Deployer = 0xE04587e0 (same as the whole zkverify stack + gateway owner).
// Ownership is transferred to the Foundation to match the original.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const GATEWAY    = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628"; // SP1VerifierGateway (v6.1.0 groth16 route live)
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const SUPERSEDES = "0xE9da9c5F40c2CDfda368885832C59609286e04ee"; // broken v1

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const bal = await hre.ethers.provider.getBalance(deployer.address);
  console.log("deployer:", deployer.address, "| balance:", hre.ethers.formatEther(bal), "AERE");
  if (deployer.address.toLowerCase() !== "0xe04587e0c6da6a30a24efe7d59701a2bffb706d9") {
    throw new Error("Unexpected deployer — expected zkverify deployer 0xE04587e0");
  }

  const ZK = await hre.ethers.getContractFactory("AereZKScreen");
  const zk = await ZK.deploy(GATEWAY);
  await zk.waitForDeployment();
  const addr = await zk.getAddress();
  console.log("\n✅ AereZKScreen (v2, fixed) deployed:", addr);

  const verifier = await zk.SP1_VERIFIER();
  console.log("   SP1_VERIFIER:", verifier, verifier.toLowerCase() === GATEWAY.toLowerCase() ? "(= gateway ✓)" : "(MISMATCH!)");
  console.log("   owner (pre-transfer):", await zk.owner());

  const tx = await zk.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("   owner (post-transfer):", await zk.owner(), (await zk.owner()).toLowerCase() === FOUNDATION.toLowerCase() ? "(= Foundation ✓)" : "(FAILED!)");

  const rec = {
    chainId: 2800,
    contract: "AereZKScreen",
    version: "v2",
    address: addr,
    sp1Verifier: GATEWAY,
    sp1VerifierVersion: "v6.1.0 (groth16 selector 0x4388a21c)",
    owner: FOUNDATION,
    deployer: deployer.address,
    supersedes: SUPERSEDES,
    fix: "void ISp1Verifier interface + try/catch — original returns(bool) reverted decoding empty returndata from the void-returning gateway even for valid proofs",
    deployedAt: new Date().toISOString(),
    deployTx: zk.deploymentTransaction()?.hash,
  };
  const out = path.join(__dirname, "..", "deployments", "zkscreen-v2.json");
  fs.writeFileSync(out, JSON.stringify(rec, null, 2));
  console.log("\nwrote", out);
}

main().catch(e => { console.error(e); process.exit(1); });
