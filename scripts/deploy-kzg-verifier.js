// deploy-kzg-verifier.js
//
// Deploys AereKZGVerifier on AERE Chain 2800 and performs a live end-to-end
// verification of the OFFICIAL go-ethereum EIP-4844 point-evaluation
// known-answer test vector on-chain (state-changing tx), plus a negative
// (corrupted-proof) view check.
//
// PRE-CHECKED (2026-07-10, read-only): the point-evaluation precompile at
// 0x0A is LIVE on chain 2800; the KAT input returns the canonical 64-byte
// output (FIELD_ELEMENTS_PER_BLOB=4096 | BLS_MODULUS) and a corrupted proof
// raises a Besu precompile error. eth_estimateGas for the raw precompile
// call was 74,949.
//
// Run (where the deployer key is configured):
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-kzg-verifier.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const kat = require("../test/fixtures/kzg-point-evaluation-kat.json");

const OUT = path.join(__dirname, "..", "deployments", "kzg-verifier.json");

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  // ---- pre-deploy sanity: precompile must answer the KAT on THIS chain ----
  const raw = await ethers.provider.call({
    to: "0x000000000000000000000000000000000000000A",
    data: kat.input,
  });
  if (raw !== kat.expected) {
    throw new Error("precompile 0x0A did not return the canonical KAT output; aborting");
  }
  console.log("precompile 0x0A KAT check   -> canonical 64-byte return OK");

  const F = await ethers.getContractFactory("AereKZGVerifier");
  const v = await F.deploy();
  await v.waitForDeployment();
  const address = await v.getAddress();
  const deployTx = v.deploymentTransaction();
  console.log("deployed:", address, "(tx", deployTx.hash + ")");

  // ---- live read-only checks through the contract (eth_call) ----
  const okView = await v.checkPointEvaluation(kat.input);
  console.log("checkPointEvaluation(KAT)   ->", okView);

  let tamperedRejected = false;
  const bad = ethers.getBytes(kat.input);
  bad[bad.length - 1] ^= 0x01; // corrupt last byte of the 48-byte proof
  try {
    await v.checkPointEvaluation(ethers.hexlify(bad));
  } catch (e) {
    tamperedRejected = true;
  }
  console.log("checkPointEvaluation(tampered proof) rejected ->", tamperedRejected);

  if (!okView || !tamperedRejected) {
    throw new Error("live KAT sanity check failed; aborting before recording result");
  }

  // ---- state-changing on-chain verification (records result + emits event) ----
  const tx = await v.verifyPointEvaluation(kat.input);
  const rc = await tx.wait();
  const count = await v.verificationCount();
  const rec = await v.getVerification(0);
  console.log("verifyPointEvaluation tx :", rc.hash);
  console.log("  block                  :", rc.blockNumber);
  console.log("  gasUsed                :", rc.gasUsed.toString());
  console.log("  verificationCount      :", count.toString());
  console.log("  record.versionedHash   :", rec.versionedHash);
  console.log("  record.z               :", rec.z);
  console.log("  record.y               :", rec.y);

  if (count !== 1n || rec.versionedHash !== kat.versionedHash || rec.z !== kat.z || rec.y !== kat.y) {
    throw new Error("on-chain record does not match the KAT; investigate before publishing");
  }

  const out = {
    chainId: Number(net.chainId),
    contract: "AereKZGVerifier",
    address,
    scheme:
      "EIP-4844 KZG point-evaluation verification via the 0x0A precompile (BLS12-381, " +
      "official ceremony trusted setup, FIELD_ELEMENTS_PER_BLOB=4096). The contract " +
      "staticcalls the precompile, enforces the canonical 64-byte return, and keeps an " +
      "append-only record of verified (sender, versionedHash, z, y).",
    kat: {
      source: kat.source,
      versionedHash: kat.versionedHash,
      z: kat.z,
      y: kat.y,
      commitment: kat.commitment,
      proof: kat.proof,
    },
    liveCheckValid: okView,
    liveCheckTamperedRejected: tamperedRejected,
    onChainVerifyTx: rc.hash,
    onChainVerifyBlock: rc.blockNumber,
    onChainVerifyGasUsed: rc.gasUsed.toString(),
    verificationCount: count.toString(),
    deployTx: deployTx.hash,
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
