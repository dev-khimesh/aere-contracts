// deploy-consensus-pqc-attestor.js
//
// Deploys AereConsensusPQCAttestor on AERE chain 2800, registers the three real
// QBFT validators' Falcon-512 public keys, then runs a fully genuine end-to-end
// demonstration over a REAL finalized block:
//
//   - loads real Falcon-512 signatures (produced by the NIST round-3 reference
//     signer on the SP1 server) over that block's 32-byte hash,
//   - confirms each passes the REAL on-chain AereFalcon512Verifier (eth_call),
//   - submits each as an on-chain attestBlock (full Falcon verify per tx),
//   - reaches the two-thirds POST-QUANTUM FINALIZED state for the real block.
//
// HONEST SCOPE: this is a post-quantum FINALITY-ATTESTATION layer running
// alongside Besu QBFT (which still signs blocks with ECDSA). It does NOT replace
// Besu's internal block signing. With three Foundation validators it is as
// centralized as consensus today, and decentralizes as the validator set grows.
//
// Run:
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-consensus-pqc-attestor.js --network aere
//
// Falcon signatures are read from a scratch file produced off-repo (make-sigs.mjs);
// pass its path via FALCON_SIGS=... (defaults to the scratchpad location).

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const VERIFIER = "0x4E8e9682329e646784fB3bd01430aA4bA54D8fFC"; // live AereFalcon512Verifier
const SIGS_PATH =
  process.env.FALCON_SIGS ||
  "C:/Users/Jessica/AppData/Local/Temp/claude/C--Users-Jessica-Documents-AereNetwork/a45b948b-a329-49e8-b33a-6e70fdaf0c37/scratchpad/falcon-sigs.json";
const OUT = path.join(__dirname, "..", "deployments", "consensus-pqc-attestor.json");
const ATTEST_GAS = 12_000_000n; // ~10.42M needed; per-tx RPC gas cap is 2^24 (16,777,216)

const VERIFIER_ABI = [
  "function verify(bytes pk, bytes message, bytes nonce, bytes compSig) view returns (bool)",
];

function splitSig(falconSigHex) {
  const h = falconSigHex.replace(/^0x/, "");
  return { nonce: "0x" + h.slice(0, 80), compSig: "0x" + h.slice(80) }; // 40-byte nonce
}

async function main() {
  const sigs = JSON.parse(fs.readFileSync(SIGS_PATH, "utf8"));
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  console.log("block   :", sigs.blockNumber, "hash", sigs.blockHash);
  if (Number(net.chainId) !== sigs.chainId) throw new Error("chainId mismatch");

  // ---- deploy ----
  const F = await ethers.getContractFactory("AereConsensusPQCAttestor");
  const c = await F.deploy(VERIFIER);
  await c.waitForDeployment();
  const address = await c.getAddress();
  const deployTx = c.deploymentTransaction();
  console.log("deployed:", address, "(tx", deployTx.hash + ")");
  if ((await c.verifier()).toLowerCase() !== VERIFIER.toLowerCase()) throw new Error("verifier wiring wrong");

  // ---- register the three real validators' Falcon public keys ----
  const registerTxs = [];
  for (const v of sigs.validators) {
    const tx = await c.registerValidator(v.address, v.pubKey);
    const rc = await tx.wait();
    registerTxs.push({ validator: v.address, tx: rc.hash, block: rc.blockNumber });
    console.log(`registered ${v.address} (Falcon pk ${(v.pubKey.length - 2) / 2} bytes) tx ${rc.hash}`);
  }
  const totalValidators = await c.totalValidators();
  const quorum = await c.quorumThreshold();
  console.log("totalValidators:", totalValidators.toString(), "quorumThreshold (2/3):", quorum.toString());

  // ---- confirm each Falcon sig passes the REAL on-chain verifier (eth_call) ----
  const verifier = new ethers.Contract(VERIFIER, VERIFIER_ABI, ethers.provider);
  for (const v of sigs.validators) {
    const { nonce, compSig } = splitSig(v.falconSig);
    const ok = await verifier.verify(v.pubKey, sigs.blockHash, nonce, compSig);
    console.log(`on-chain verifier.verify(${v.address}) => ${ok}`);
    if (!ok) throw new Error(`on-chain verifier rejected ${v.address}`);
  }

  // ---- submit attestations; reach two-thirds finality ----
  const attestTxs = [];
  let finalizedAt = null;
  for (let i = 0; i < sigs.validators.length; i++) {
    const v = sigs.validators[i];
    // static pre-check (reverts if the on-chain Falcon verify would fail)
    await c.attestBlock.staticCall(sigs.blockNumber, sigs.blockHash, v.address, v.falconSig);
    const tx = await c.attestBlock(sigs.blockNumber, sigs.blockHash, v.address, v.falconSig, { gasLimit: ATTEST_GAS });
    const rc = await tx.wait();
    const count = await c.getAttestCount(sigs.blockNumber, sigs.blockHash);
    const finalized = await c.isPostQuantumFinalized(sigs.blockNumber, sigs.blockHash);
    console.log(
      `attest ${i + 1}/${sigs.validators.length} by ${v.address}: tx ${rc.hash} block ${rc.blockNumber} ` +
        `gas ${rc.gasUsed.toString()} -> count=${count} finalized=${finalized}`
    );
    attestTxs.push({
      validator: v.address,
      tx: rc.hash,
      block: rc.blockNumber,
      gasUsed: rc.gasUsed.toString(),
      attestCountAfter: Number(count),
      finalizedAfter: finalized,
    });
    if (finalized && finalizedAt === null) finalizedAt = i + 1;
  }

  const finalCount = await c.getAttestCount(sigs.blockNumber, sigs.blockHash);
  const finalFinalized = await c.isPostQuantumFinalized(sigs.blockNumber, sigs.blockHash);
  const finalizedAtBlock = await c.finalizedAtBlock(await c.attestationKey(sigs.blockNumber, sigs.blockHash));
  console.log("FINAL: attestCount", finalCount.toString(), "postQuantumFinalized", finalFinalized);
  if (!finalFinalized) throw new Error("did not reach post-quantum finality");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereConsensusPQCAttestor",
    address,
    verifier: VERIFIER,
    scope:
      "Post-quantum FINALITY-ATTESTATION layer. Runs ALONGSIDE Besu QBFT, which still " +
      "signs blocks with ECDSA (secp256k1). This does NOT replace Besu's internal block " +
      "signing (that would be a Besu Java consensus fork, out of scope) and is NOT " +
      "'post-quantum consensus'. Each registered validator additionally signs a finalized " +
      "block's 32-byte hash with NIST Falcon-512; the signature is verified in full on-chain " +
      "by AereFalcon512Verifier and bound to the validator by its registered Falcon public " +
      "key (not by the ECDSA tx sender, which would defeat the post-quantum property). When " +
      "at least two thirds of registered validators have a verified Falcon-512 attestation " +
      "for the same (blockNumber, blockHash), the block is marked POST-QUANTUM FINALIZED. " +
      "With three Foundation validators this is as centralized as AERE consensus is today; " +
      "it decentralizes as the validator set grows (path to 7, then 21).",
    falconSigner:
      "NIST Falcon-512 round-3 reference C implementation (crypto_sign) built on the SP1 " +
      "server; each signature self-verified by the reference crypto_sign_open (OPEN_RC=0) " +
      "before submission.",
    totalValidators: Number(totalValidators),
    quorumThreshold: Number(quorum),
    validators: sigs.validators.map((v) => ({
      address: v.address,
      falconPubKeyBytes: (v.pubKey.length - 2) / 2,
      falconSigBytes: (v.falconSig.length - 2) / 2,
      refVerifyOpenRc: v.refVerifyOpenRc,
      refVerifyMsgMatch: v.refVerifyMsgMatch,
    })),
    attestedBlock: { number: sigs.blockNumber, hash: sigs.blockHash },
    postQuantumFinalized: finalFinalized,
    finalizedAtAttestation: finalizedAt, // reached at the Nth attestation
    finalizedAtChainBlock: Number(finalizedAtBlock),
    deployTx: deployTx.hash,
    registerTxs,
    attestTxs,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
