// Redeploy AereZKScreen v3 — adds the CRITICAL root-binding soundness fix.
//
// v2 fixed the void-gateway bool-decode bug but left a critical soundness hole:
// the allowlist Merkle root (extraDataHash) was prover-chosen and unchecked, so
// anyone could self-clear by proving membership in an allowlist of their own
// making. v3 binds a Foundation-set `authorizedRoot` per program and requires
// the proof's extraDataHash == authorizedRoot; adds setAuthorizedRoot (rotation)
// and revoke (per-user). Neither v1 nor v2 had any program registered, so no
// state migration is needed.
//
// Deployer = 0xE04587e0 (zkverify stack deployer + gateway owner). Ownership
// transferred to the Foundation.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const GATEWAY    = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const SUPERSEDES = "0x140572e018C0342336dbaAa1713281c15678aFa7"; // v2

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
  console.log("\n✅ AereZKScreen (v3, root-binding) deployed:", addr);

  const verifier = await zk.SP1_VERIFIER();
  console.log("   SP1_VERIFIER:", verifier, verifier.toLowerCase() === GATEWAY.toLowerCase() ? "(= gateway ✓)" : "(MISMATCH!)");

  const tx = await zk.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("   owner:", await zk.owner(), (await zk.owner()).toLowerCase() === FOUNDATION.toLowerCase() ? "(= Foundation ✓)" : "(FAILED!)");

  const rec = {
    chainId: 2800,
    contract: "AereZKScreen",
    version: "v3",
    address: addr,
    sp1Verifier: GATEWAY,
    sp1VerifierVersion: "v6.1.0 (groth16 selector 0x4388a21c)",
    owner: FOUNDATION,
    deployer: deployer.address,
    supersedes: SUPERSEDES,
    fix: "root binding — submitProof requires extraDataHash == program.authorizedRoot (closes self-clear soundness break); + setAuthorizedRoot rotation + revoke",
    deployedAt: new Date().toISOString(),
    deployTx: zk.deploymentTransaction()?.hash,
  };
  const out = path.join(__dirname, "..", "deployments", "zkscreen-v3.json");
  fs.writeFileSync(out, JSON.stringify(rec, null, 2));
  console.log("\nwrote", out);
}

main().catch(e => { console.error(e); process.exit(1); });
