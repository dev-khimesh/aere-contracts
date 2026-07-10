// Deploy AereZKMLVerifier, register the MNIST digit-classifier model, and verify
// a REAL Groth16 proof of a private MNIST inference on chain 2800.
//
// Flow (single run):
//   1. deploy AereZKMLVerifier(GATEWAY)   [owner = deployer]
//   2. registerModel(vkey, modelHash, numClasses=10, accuracyBps, description)
//   3. submitInference(vkey, publicValues, proof)  -> the on-chain verify tx
//   4. transferOwnership(FOUNDATION)
//   5. write deployments/zkml-mnist-verifier.json
//
// The proof json is produced by zkml-mnist/script on the SP1 prover server.
// Env: PROOF_JSON (path), META_JSON (path, for accuracy), PRIVATE_KEY.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const GATEWAY = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const proofPath = process.env.PROOF_JSON ||
    path.join(__dirname, "..", "..", "zk-circuits", "zkml-mnist", "verified-proof.json");
  const metaPath = process.env.META_JSON ||
    path.join(__dirname, "..", "..", "zk-circuits", "zkml-mnist", "meta.json");
  const proof = JSON.parse(fs.readFileSync(proofPath, "utf8"));
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : null;

  const accuracyBps = meta ? Math.round(meta.int_test_acc * 10000) : 9798;
  const numClasses = 10;
  const description =
    "AereZKML-MNIST: quantized 784->256->10 integer MLP, private MNIST digit inference proven in SP1 zkVM. " +
    `Measured integer test-set accuracy ${(accuracyBps / 100).toFixed(2)}% on 10,000 MNIST test images.`;

  const [deployer] = await hre.ethers.getSigners();
  const bal = await hre.ethers.provider.getBalance(deployer.address);
  console.log("deployer:", deployer.address, "| balance:", hre.ethers.formatEther(bal), "AERE");
  console.log("vkey      :", proof.vkey);
  console.log("modelHash :", proof.modelHash);
  console.log("predicted :", proof.predictedClass, "| trueLabel:", proof.trueLabel, "| imageIdx:", proof.imageIdx);
  console.log("accuracy  :", accuracyBps, "bps");
  console.log("proof user:", proof.user);
  if (proof.user.toLowerCase() !== deployer.address.toLowerCase()) {
    throw new Error(`proof user ${proof.user} != deployer ${deployer.address}; submitInference requires user==msg.sender`);
  }

  // 1. deploy
  const F = await hre.ethers.getContractFactory("AereZKMLVerifier");
  const c = await F.deploy(GATEWAY);
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log("\nAereZKMLVerifier deployed:", addr);
  const v = await c.SP1_VERIFIER();
  console.log("SP1_VERIFIER:", v, v.toLowerCase() === GATEWAY.toLowerCase() ? "(= gateway OK)" : "(MISMATCH)");

  // 2. register model
  const rtx = await c.registerModel(proof.vkey, proof.modelHash, numClasses, accuracyBps, description);
  const rrc = await rtx.wait();
  console.log("registerModel tx:", rrc.hash, "| block", rrc.blockNumber);

  // 3. stateless verify view first (reverts if invalid)
  let viewPred;
  try {
    viewPred = await c.verify(proof.vkey, proof.publicValues, proof.proof);
    console.log("verify() view predictedClass:", viewPred.toString());
  } catch (e) {
    console.error("verify() view REVERTED — proof invalid on-chain:", e.shortMessage || e.message);
    throw e;
  }

  // 4. submitInference (records + emits) — THE on-chain verification tx
  const stx = await c.submitInference(proof.vkey, proof.publicValues, proof.proof);
  const src = await stx.wait();
  console.log("submitInference tx:", src.hash, "| block", src.blockNumber, "| gasUsed", src.gasUsed.toString());
  console.log("status:", src.status === 1 ? "SUCCESS (proof verified on-chain)" : "FAILED");

  const latest = await c.latestPrediction(deployer.address, proof.vkey);
  console.log("latestPrediction:", { exists: latest[0], predictedClass: latest[1].toString(), at: latest[2].toString() });
  const count = await c.inferenceCount(proof.vkey);
  console.log("inferenceCount:", count.toString());

  // 5. transfer ownership to Foundation
  const otx = await c.transferOwnership(FOUNDATION);
  await otx.wait();
  console.log("owner:", await c.owner(), (await c.owner()).toLowerCase() === FOUNDATION.toLowerCase() ? "(= Foundation OK)" : "(FAILED)");

  const rec = {
    chainId: 2800,
    contract: "AereZKMLVerifier",
    address: addr,
    sp1Verifier: GATEWAY,
    sp1VerifierVersion: "v6.1.0 (groth16 selector 0x4388a21c)",
    owner: FOUNDATION,
    deployer: deployer.address,
    model: {
      program: "AereZKML-MNIST — private inference of a trained, quantized 784->256->10 MNIST digit MLP",
      architecture: "784 -> 256 (ReLU) -> 10, integer/fixed-point (i64), argmax; input pixels 0..255 with 1/255 folded into layer-1 weights",
      programVKey: proof.vkey,
      modelHash: proof.modelHash,
      numClasses,
      quant: meta ? meta.quant : { S1: 64, S2: 64, SHIFT: 7 },
      weightsBinBytes: meta ? meta.weights_bin_bytes : 407592,
      floatTestAccuracy: meta ? meta.float_test_acc : null,
      integerTestAccuracy: meta ? meta.int_test_acc : accuracyBps / 10000,
      integerTestCorrect: meta ? meta.int_test_correct : null,
      testTotal: meta ? meta.test_total : 10000,
      accuracyBps,
      trainedOn: "MNIST training set (60,000 images), accuracy measured on the 10,000-image MNIST test set",
      guestCycles: 5216253,
      guestCyclesNote: "with SP1 keccak precompile (tiny-keccak patch-2.0.2-sp1-6.2.0); 24.5M without it",
    },
    provenImage: {
      idx: proof.imageIdx,
      trueLabel: proof.trueLabel,
      predictedClass: proof.predictedClass,
      note: "private 28x28 MNIST test image; only the predicted digit is public, the image is a zkVM witness",
    },
    registerModelTx: rrc.hash,
    onChainVerifyTx: src.hash,
    onChainVerifyBlock: src.blockNumber,
    onChainVerifyGasUsed: src.gasUsed.toString(),
    onChainResult: src.status === 1,
    deployTx: c.deploymentTransaction()?.hash,
    deployedAt: new Date().toISOString(),
    supersedes: {
      program: "AereZKML toy MLP (4->8->3, hand-picked weights)",
      note: "this is a genuinely trained MNIST classifier with measured real test-set accuracy",
    },
  };
  const out = path.join(__dirname, "..", "deployments", "zkml-mnist-verifier.json");
  fs.writeFileSync(out, JSON.stringify(rec, null, 2));
  console.log("\nwrote", out);
}

main().catch((e) => { console.error(e); process.exit(1); });
