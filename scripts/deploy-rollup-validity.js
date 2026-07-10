// deploy-rollup-validity.js
//
// Deploys AereRollupValidity (hardest-tier roadmap: validity/ZK proofs for the
// rollup) on AERE Chain 2800, then submits ONE REAL SP1 Groth16 validity proof
// of AERE's deterministic rollup executor (aere-block-stm) as epoch 0.
//
// The proof is produced by the real SP1 v6 prover off-chain; this script
// does NOT fabricate anything — it reads the proof artifact and calls
// submitEpoch(publicValues, proof), which reverts unless the SP1VerifierGateway
// accepts the Groth16 proof for PROGRAM_VKEY.
//
// HONEST SCOPE: this proves the CURRENT bounded-VM executor (Transfer / Sweep /
// Increment / AmmSwap over a balance-storage map), NOT a full EVM. The honest
// next step is swapping the guest VM for revm.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-rollup-validity.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "rollup-validity.json");

// Constructor args (see the staged README + proof continuity).
const SP1_GATEWAY = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";
const PROGRAM_VKEY = "0x00c3973701a7fd9042633528a2c4bc1bbc5fdb91ac9cd3f1098c4048271984ad";
const GENESIS_ROOT = "0x80a993bc4434f4e6fdc70733d865bc0def270d30fb64d18f0a3c880a90a6e386"; // == proof.prevRoot

const EIP7825_CAP = 16777216n; // 2^24 per-tx gas cap (Fusaka)

// Proof artifact: real SP1 Groth16 proof written by the off-chain prover.
const PROOF_PATHS = [
  process.env.PROOF_JSON,
  "/root/rollup-validity-proof.json",
  path.join(__dirname, "..", "deployments", "rollup-validity-proof.json"),
].filter(Boolean);

function loadProof() {
  for (const p of PROOF_PATHS) {
    if (p && fs.existsSync(p)) {
      return { proof: JSON.parse(fs.readFileSync(p, "utf8")), path: p };
    }
  }
  throw new Error("proof json not found in: " + PROOF_PATHS.join(", "));
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  const { proof: pj, path: proofPath } = loadProof();
  console.log("proof   :", proofPath, "(proofBytes", (pj.proof.length - 2) / 2, "pvBytes", (pj.publicValues.length - 2) / 2 + ")");

  // ---- deploy (idempotent) ----
  const F = await ethers.getContractFactory("AereRollupValidity");
  let c, address, deployTx, deployBlock;
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address && (await ethers.provider.getCode(prev.address)) !== "0x") {
      address = prev.address;
      c = await ethers.getContractAt("AereRollupValidity", address);
      console.log("already deployed at", address, "- reusing");
    }
  }
  if (!c) {
    c = await F.deploy(SP1_GATEWAY, PROGRAM_VKEY, GENESIS_ROOT);
    await c.waitForDeployment();
    address = await c.getAddress();
    deployTx = c.deploymentTransaction();
    const rc = await deployTx.wait();
    deployBlock = rc.blockNumber;
    console.log("deployed:", address, "(tx", deployTx.hash + ")");
  }

  const code = await ethers.provider.getCode(address);
  if (code === "0x") throw new Error("no code at deployed address");

  // immutables + initial state
  const sp1 = await c.SP1_VERIFIER();
  const vkey = await c.PROGRAM_VKEY();
  const genesis = await c.GENESIS_ROOT();
  const latestBefore = await c.latestRoot();
  const epochBefore = await c.epochCount();
  console.log("SP1_VERIFIER:", sp1);
  console.log("PROGRAM_VKEY:", vkey);
  console.log("GENESIS_ROOT:", genesis, " latestRoot:", latestBefore, " epochCount:", epochBefore.toString());
  if (sp1.toLowerCase() !== SP1_GATEWAY.toLowerCase()) throw new Error("SP1_VERIFIER mismatch");
  if (vkey.toLowerCase() !== PROGRAM_VKEY.toLowerCase()) throw new Error("PROGRAM_VKEY mismatch");
  if (genesis.toLowerCase() !== GENESIS_ROOT.toLowerCase()) throw new Error("GENESIS_ROOT mismatch");

  // ---- submit epoch 0 (idempotent) ----
  let submitTxHash, submitBlock, submitStatus, estGas;
  if (epochBefore === 0n) {
    // 1) estimate gas FIRST and confirm it is under the EIP-7825 per-tx cap.
    estGas = await c.submitEpoch.estimateGas(pj.publicValues, pj.proof);
    console.log("estimateGas(submitEpoch):", estGas.toString(), " EIP-7825 cap:", EIP7825_CAP.toString());
    if (estGas > EIP7825_CAP) {
      throw new Error(`submitEpoch estimate ${estGas} EXCEEDS EIP-7825 cap ${EIP7825_CAP}; NOT forcing.`);
    }

    // 2) send the real proof.
    const tx = await c.submitEpoch(pj.publicValues, pj.proof);
    console.log("submitEpoch tx:", tx.hash, "- waiting...");
    const rc = await tx.wait();
    submitTxHash = tx.hash;
    submitBlock = rc.blockNumber;
    submitStatus = rc.status;
    console.log("submit status:", rc.status, " gasUsed:", rc.gasUsed.toString());
    if (rc.status !== 1) throw new Error("submitEpoch tx reverted (status != 1)");
  } else {
    console.log("epochCount already", epochBefore.toString(), "- skipping resubmit (idempotent)");
  }

  // ---- read back on-chain proof of the recorded epoch ----
  const latestRoot = await c.latestRoot();
  const epochCount = await c.epochCount();
  const e0 = await c.getEpoch(0);
  const batchToEpoch = await c.batchToEpoch(pj.batchHash);
  console.log("latestRoot :", latestRoot);
  console.log("epochCount :", epochCount.toString());
  console.log("epoch[0]   : prev", e0[0], "post", e0[1], "batch", e0[2], "numTxns", e0[3].toString(), "at", e0[4].toString());
  console.log("batchToEpoch[batchHash]:", batchToEpoch.toString());

  if (epochCount !== 1n) throw new Error("epochCount != 1 after submit");
  if (latestRoot.toLowerCase() !== pj.postRoot.toLowerCase()) throw new Error("latestRoot != proof.postRoot");
  if (e0[0].toLowerCase() !== pj.prevRoot.toLowerCase()) throw new Error("epoch[0].prevRoot mismatch");
  if (e0[1].toLowerCase() !== pj.postRoot.toLowerCase()) throw new Error("epoch[0].postRoot mismatch");
  if (e0[2].toLowerCase() !== pj.batchHash.toLowerCase()) throw new Error("epoch[0].batchHash mismatch");
  if (batchToEpoch !== 1n) throw new Error("batchToEpoch != 1");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereRollupValidity",
    roadmap: "validity (ZK) proofs for the rollup — on-chain settlement anchor for SP1 Groth16 validity proofs of AERE's rollup executor",
    address,
    deployTx: deployTx ? deployTx.hash : "(pre-existing)",
    deployBlock,
    deployer: deployer.address,
    codeBytes: (code.length - 2) / 2,
    deployedAt: new Date().toISOString(),
    constructorInputs: { sp1Verifier: SP1_GATEWAY, programVKey: PROGRAM_VKEY, genesisRoot: GENESIS_ROOT },
    proofArtifact: {
      source: proofPath,
      selector: pj.proofSelector,
      vkey: pj.vkey,
      proofBytes: (pj.proof.length - 2) / 2,
      publicValuesBytes: (pj.publicValues.length - 2) / 2,
      prevRoot: pj.prevRoot,
      postRoot: pj.postRoot,
      batchHash: pj.batchHash,
      numTxns: pj.numTxns,
    },
    epoch0Submission: {
      submitTx: submitTxHash || "(already recorded before this run)",
      submitBlock,
      status: submitStatus,
      estimateGas: estGas ? estGas.toString() : undefined,
      eip7825Cap: EIP7825_CAP.toString(),
      underCap: estGas ? estGas <= EIP7825_CAP : undefined,
    },
    readVerification: {
      "SP1_VERIFIER": sp1,
      "PROGRAM_VKEY": vkey,
      "GENESIS_ROOT": genesis,
      "latestRoot": latestRoot,
      "epochCount": epochCount.toString(),
      "epoch[0].prevRoot": e0[0],
      "epoch[0].postRoot": e0[1],
      "epoch[0].batchHash": e0[2],
      "epoch[0].numTxns": e0[3].toString(),
      "batchToEpoch[batchHash]": batchToEpoch.toString(),
    },
    scopeNotes: [
      "REAL SP1 v6 Groth16 validity proof, verified through the SP1VerifierGateway (selector 0x4388a21c) on-chain. submitEpoch reverts unless the gateway accepts the proof for PROGRAM_VKEY.",
      "Proves the state transition of AERE's CURRENT rollup executor: a BOUNDED VM (Transfer/Sweep/Increment/AmmSwap over a balance/storage map). It is NOT arbitrary EVM bytecode.",
      "postRoot is byte-identical to the production aere-block-stm executor's state root for the same 5-tx batch. Honest next step toward a full validity rollup: replace the guest VM with revm (separate multi-quarter effort).",
      "No owner, no admin. SP1_VERIFIER, PROGRAM_VKEY and GENESIS_ROOT are immutable; epoch submission is permissionless and gated only by the zk proof plus prevRoot==latestRoot continuity.",
    ],
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
