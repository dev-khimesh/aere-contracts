// Deploy AereProofAggregator, register the aggregation program + the real inner
// programs, and VERIFY a REAL recursive SP1 aggregation Groth16 proof on chain
// 2800. The proof folds N real, distinct inner SP1 proofs (production programs
// already live on chain 2800) into ONE proof of proofs.
//
// Flow (single run):
//   1. deploy AereProofAggregator(GATEWAY)                 [owner = deployer]
//   2. registerAggProgram(aggProgramVKey, desc)
//   3. registerInnerProgram(koalabearDigest, onChainVKey, label) for each inner
//   4. verifyAggregation(...) view                         [reverts if invalid]
//   5. recordAggregation(...)                              -> THE on-chain verify tx
//   6. transferOwnership(FOUNDATION)
//   7. write deployments/proof-aggregator.json
//
// Env: PROOF_JSON (path to agg-real-composite-proof.json), PRIVATE_KEY.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const GATEWAY = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const proofPath =
    process.env.PROOF_JSON ||
    path.join(__dirname, "..", "..", "zk-circuits", "recursive-aggregation", "verified-real-aggregation.json");
  const agg = JSON.parse(fs.readFileSync(proofPath, "utf8"));

  const aggVKey = agg.aggProgramVKey;
  const inner = agg.inner;
  const innerDigests = inner.map((x) => x.koalabearVKeyDigest);
  const innerPvHashes = inner.map((x) => x.publicValuesSha256);

  const [deployer] = await hre.ethers.getSigners();
  const bal = await hre.ethers.provider.getBalance(deployer.address);
  console.log("deployer        :", deployer.address, "| balance:", hre.ethers.formatEther(bal), "AERE");
  console.log("aggProgramVKey  :", aggVKey);
  console.log("innerCount      :", agg.innerCount);
  console.log("compositeDigest :", agg.compositeDigest);
  console.log("publicValues    :", agg.publicValues, `(${(agg.publicValues.length - 2) / 2} bytes)`);
  console.log("proof selector  :", agg.proofSelector);
  for (const x of inner) {
    console.log(`  - ${x.program.padEnd(12)} onChainVKey ${x.onChainVKey}  koalabear ${x.koalabearVKeyDigest}`);
  }

  // 1. deploy
  const F = await hre.ethers.getContractFactory("AereProofAggregator");
  const c = await F.deploy(GATEWAY);
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log("\nAereProofAggregator deployed:", addr);
  const v = await c.SP1_VERIFIER();
  console.log("SP1_VERIFIER:", v, v.toLowerCase() === GATEWAY.toLowerCase() ? "(= gateway OK)" : "(MISMATCH)");

  // 2. register the aggregation program
  const desc =
    `AERE recursive SP1 aggregation program: folds ${agg.innerCount} real inner SP1 proofs ` +
    `(verify_sp1_proof) into one Groth16 proof; composite = ${agg.compositeFormula || "sha256(u32be(n)||(vk_i||sha256(pv_i))...)"}`;
  let tx = await c.registerAggProgram(aggVKey, desc);
  let rc = await tx.wait();
  console.log("registerAggProgram tx:", rc.hash, "| block", rc.blockNumber);

  // 3. register each real inner program (KoalaBear digest -> label + on-chain vkey)
  const registerTxs = [];
  for (const x of inner) {
    const rtx = await c.registerInnerProgram(x.koalabearVKeyDigest, x.onChainVKey, x.program);
    const rrc = await rtx.wait();
    registerTxs.push({ program: x.program, tx: rrc.hash, block: rrc.blockNumber });
    console.log(`registerInnerProgram ${x.program}:`, rrc.hash, "| block", rrc.blockNumber);
  }

  // 4. stateless verify view first (reverts if invalid on-chain)
  let composite;
  try {
    composite = await c.verifyAggregation(aggVKey, innerDigests, innerPvHashes, agg.publicValues, agg.proof);
    console.log("verifyAggregation() view composite:", composite);
    if (composite.toLowerCase() !== agg.compositeDigest.toLowerCase()) {
      throw new Error(`composite mismatch: view ${composite} != json ${agg.compositeDigest}`);
    }
  } catch (e) {
    console.error("verifyAggregation() view REVERTED, proof invalid on-chain:", e.shortMessage || e.message);
    throw e;
  }

  // 5. recordAggregation: THE on-chain verification tx
  const stx = await c.recordAggregation(aggVKey, innerDigests, innerPvHashes, agg.publicValues, agg.proof);
  const src = await stx.wait();
  console.log("recordAggregation tx:", src.hash, "| block", src.blockNumber, "| gasUsed", src.gasUsed.toString());
  console.log("status:", src.status === 1 ? "SUCCESS (recursive aggregation proof verified on-chain)" : "FAILED");

  const rec0 = await c.getAggregation(agg.compositeDigest);
  console.log("getAggregation:", {
    exists: rec0[0],
    aggVKey: rec0[1],
    count: rec0[2].toString(),
    recognized: rec0[3].toString(),
    at: rec0[4].toString(),
    submitter: rec0[5],
  });
  const total = await c.aggregationCount();
  console.log("aggregationCount:", total.toString());

  // 6. transfer ownership to Foundation
  const otx = await c.transferOwnership(FOUNDATION);
  await otx.wait();
  console.log("owner:", await c.owner(), (await c.owner()).toLowerCase() === FOUNDATION.toLowerCase() ? "(= Foundation OK)" : "(FAILED)");

  const out = {
    chainId: 2800,
    contract: "AereProofAggregator",
    address: addr,
    sp1Verifier: GATEWAY,
    sp1VerifierVersion: "v6.x (groth16 selector 0x4388a21c)",
    owner: FOUNDATION,
    deployer: deployer.address,
    aggregation: {
      note: agg.note,
      aggProgramVKey: aggVKey,
      innerCount: agg.innerCount,
      compositeDigest: agg.compositeDigest,
      compositeFormula: agg.compositeFormula,
      publicValues: agg.publicValues,
      proofSelector: agg.proofSelector,
      inner: inner.map((x) => ({
        program: x.program,
        onChainVKey: x.onChainVKey,
        koalabearVKeyDigest: x.koalabearVKeyDigest,
        publicValuesSha256: x.publicValuesSha256,
        publicValuesLen: x.publicValuesLen,
      })),
    },
    registerAggProgramTx: rc.hash,
    registerInnerProgramTxs: registerTxs,
    onChainVerifyTx: src.hash,
    onChainVerifyBlock: src.blockNumber,
    onChainVerifyGasUsed: src.gasUsed.toString(),
    onChainResult: src.status === 1,
    deployTx: c.deploymentTransaction()?.hash,
    deployedAt: new Date().toISOString(),
  };
  const outPath = path.join(__dirname, "..", "deployments", "proof-aggregator.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log("\nwrote", outPath);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
