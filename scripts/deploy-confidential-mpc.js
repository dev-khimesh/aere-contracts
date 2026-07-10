// deploy-confidential-mpc.js
//
// Deploy AereConfidentialCompute on AERE chain 2800, register the N committee
// signing addresses, and set the on-chain signature quorum. The committee ECDSA
// keys are generated off-repo (foundation-ops/mpc-committee/gen-keys.js,
// chmod 600); only their PUBLIC addresses are passed here.
//
// Env:
//   PRIVATE_KEY       deployer key (the existing funded chain-2800 deployer)
//   COMMITTEE_ADDRS   JSON array of committee member addresses (length n)
//   THRESHOLD         on-chain signature quorum Q (distinct committee sigs needed)
//   MPC_T             MPC reconstruction threshold t (for the record; d = t-1)
//
// Run:  PRIVATE_KEY=0x.. COMMITTEE_ADDRS='["0x..",...]' THRESHOLD=4 MPC_T=3 \
//         npx hardhat run scripts/deploy-confidential-mpc.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "confidential-mpc.json");
const FIELD_MODULUS =
  "21888242871839275222246405745257275088548364400416034343698204186575808495617";

const SCOPE =
  "Threshold-MPC confidential-compute layer. A committee of N reference nodes " +
  "jointly evaluates an agreed arithmetic circuit over parties' PRIVATE inputs " +
  "using real Shamir secret sharing (BN254 scalar field) and a real BGW " +
  "multiplication gate (local degree-2d product, then re-share and reduce back to " +
  "degree-d with the public Lagrange reduction vector). No single node, and no " +
  "colluding minority of at most t-1 = d nodes, ever learns any input; only the " +
  "agreed public outputs are revealed. THREAT MODEL: SEMI-HONEST (honest but " +
  "curious), secure against a colluding minority; NOT malicious-secure (no MACs / " +
  "cheater detection). The MPC runs OFF chain; this contract verifies a quorum of " +
  "committee ECDSA signatures over the EIP-712 canonical result and records it. The " +
  "chain does NOT re-execute the MPC and does NOT verify input confidentiality (that " +
  "is provided by the secret sharing). No owner backdoor can forge a result. " +
  "Foundation-run committee initially, as centralized as AERE consensus today, " +
  "decentralizing as the committee grows. Demo circuit: confidential quadratic " +
  "voting/funding tally revealing only sum(v) and sum(v^2). This is a confidential " +
  "arithmetic PRIMITIVE, not a general confidential VM/fhEVM. TEE path NOT built: " +
  "the reference host is an AMD EPYC-Rome cloud guest with no usable SEV-SNP/TDX/SGX " +
  "attestation, so the pure-software secret-sharing path is used instead.";

async function main() {
  const committee = JSON.parse(process.env.COMMITTEE_ADDRS || "[]");
  const threshold = parseInt(process.env.THRESHOLD || "0", 10);
  const mpcT = parseInt(process.env.MPC_T || "0", 10);
  if (!committee.length) throw new Error("COMMITTEE_ADDRS required");
  if (!threshold) throw new Error("THRESHOLD required");

  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  console.log("committee:", committee);
  console.log("on-chain quorum threshold:", threshold, " MPC reconstruction t:", mpcT);

  const F = await ethers.getContractFactory("AereConfidentialCompute");
  const c = await F.deploy();
  await c.waitForDeployment();
  const address = await c.getAddress();
  const deployTx = c.deploymentTransaction();
  console.log("deployed:", address, "(tx", deployTx.hash + ")");

  // register committee
  const registerTx = await c.registerCommittee(committee);
  const rrc = await registerTx.wait();
  console.log("registered committee, tx", rrc.hash);

  // set quorum
  const stTx = await c.setSignatureThreshold(threshold);
  const src = await stTx.wait();
  console.log("set signatureThreshold, tx", src.hash);

  // verify on-chain
  const count = Number(await c.committeeCount());
  const q = Number(await c.signatureThreshold());
  const onchainCommittee = await c.getCommittee();
  if (count !== committee.length) throw new Error("committeeCount mismatch");
  if (q !== threshold) throw new Error("threshold mismatch");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereConfidentialCompute",
    address,
    deployer: deployer.address,
    deployTx: deployTx.hash,
    registerTx: rrc.hash,
    setThresholdTx: src.hash,
    committee: onchainCommittee,
    committeeCount: count,
    signatureThreshold: q,
    mpcReconstructionThreshold: mpcT,
    fieldModulus: FIELD_MODULUS,
    fieldModulusName: "BN254 (alt_bn128) scalar field prime",
    scope: SCOPE,
    threatModel: "semi-honest, secure against a colluding minority < t; not malicious-secure",
    demoCircuit: "confidential quadratic voting: reveal only sum(v) and sum(v^2); sum(v^2) uses a real BGW multiplication per voter",
    teePath: "not built: AMD EPYC-Rome cloud guest has no usable SEV-SNP/TDX/SGX attestation",
    deployedAt: new Date().toISOString(),
    sessions: [],
    adversarial: null,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
