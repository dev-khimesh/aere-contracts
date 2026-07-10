// Tier-1 #2: Deploy the COMPLIANT privacy pool (Privacy Pools + Travel Rule).
// Association-set proofs gate withdrawals so OFAC-sanctioned addresses CANNOT
// exit — this is a sanctions-ENFORCING privacy primitive, NOT an evasion mixer.
// Denomination token = WAERE (existing, no new token).
//
// VKEY env = the compiled compliance-pool SP1 program vkey (bytes32).
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const E = hre.ethers;

const GATEWAY = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";
const WAERE   = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8";
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const vkey = process.env.VKEY;
  if (!vkey || !/^0x[0-9a-fA-F]{64}$/.test(vkey)) throw new Error("VKEY env (0x…32 bytes) required");
  const [deployer] = await E.getSigners();
  console.log("deployer:", deployer.address, "| vkey:", vkey);

  // 1. SP1 verifier adapter (uses low-level staticcall — correct void-gateway handling)
  const V = await E.getContractFactory("AereCompliancePoolSP1Verifier");
  const verifier = await V.deploy(GATEWAY, vkey);
  await verifier.waitForDeployment();
  const vAddr = await verifier.getAddress();
  console.log("AereCompliancePoolSP1Verifier:", vAddr);

  // 2. The pool — WAERE denomination, 1 WAERE fixed deposit, Foundation-governed
  const P = await E.getContractFactory("AereCompliancePool");
  const pool = await P.deploy(WAERE, E.parseEther("1"), FOUNDATION, vAddr);
  await pool.waitForDeployment();
  const pAddr = await pool.getAddress();
  console.log("AereCompliancePool:", pAddr);
  console.log("  TOKEN:", await pool.TOKEN(), "| DENOMINATION:", E.formatEther(await pool.DENOMINATION()), "WAERE");
  console.log("  FOUNDATION:", await pool.FOUNDATION());

  const rec = {
    chainId: 2800, note: "COMPLIANT privacy pool (Privacy Pools + Travel Rule; sanctions-enforcing, NOT an evasion mixer). Denomination WAERE (existing token).",
    AereCompliancePoolSP1Verifier: vAddr, AereCompliancePool: pAddr,
    gateway: GATEWAY, token: "WAERE " + WAERE, denomination: "1 WAERE", foundation: FOUNDATION,
    programVKey: vkey, deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "compliancepool.json"), JSON.stringify(rec, null, 2));
  console.log("\n✅ COMPLIANT PRIVACY POOL LIVE. wrote deployments/compliancepool.json");
}
main().catch(e => { console.error(e); process.exit(1); });
