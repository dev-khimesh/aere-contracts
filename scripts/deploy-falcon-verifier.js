// deploy-falcon-verifier.js
//
// Deploys AereFalcon512Verifier on AERE Chain 2800 and performs a live,
// end-to-end verification of an OFFICIAL NIST Falcon-512 Known-Answer-Test
// vector on-chain (state-changing tx), plus a negative (tampered) check.
//
// KAT source: falcon512-KAT.rsp from the Falcon round-3 NIST submission,
// SHA-256 dd75c946...b5cd (reproduced byte-for-byte from the reference
// PQCgenKAT generator). test/falcon512_kat0.json carries vector 0 (and 1).
//
// Run:
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-falcon-verifier.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const kat = require("../test/falcon512_kat0.json");

const OUT = path.join(__dirname, "..", "deployments", "falcon-512-verifier.json");

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  const F = await ethers.getContractFactory("AereFalcon512Verifier");
  const v = await F.deploy();
  await v.waitForDeployment();
  const address = await v.getAddress();
  const deployTx = v.deploymentTransaction();
  console.log("deployed:", address, "(tx", deployTx.hash + ")");

  // ---- live read-only KAT checks (eth_call) ----
  const validView = await v.verifySignedMessage(kat.pk, kat.sm);
  console.log("verifySignedMessage(KAT#0 valid)   ->", validView);

  const tb = ethers.getBytes(kat.sm);
  tb[tb.length - 5] ^= 0x02; // corrupt a byte inside the signature region
  const validTamper = await v.verifySignedMessage(kat.pk, ethers.hexlify(tb));
  console.log("verifySignedMessage(KAT#0 tampered)->", validTamper);

  const valid1 = await v.verifySignedMessage(kat.pk1, kat.sm1);
  console.log("verifySignedMessage(KAT#1 valid)   ->", valid1);

  if (!validView || validTamper || !valid1) {
    throw new Error("live KAT sanity check failed; aborting before recording result");
  }

  // ---- state-changing on-chain verification (records result + emits event) ----
  const tx = await v.verifyAndRecord(kat.pk, kat.sm);
  const rc = await tx.wait();
  const lastResult = await v.lastResult();
  const verifyCount = await v.verifyCount();
  console.log("verifyAndRecord tx :", rc.hash);
  console.log("  block            :", rc.blockNumber);
  console.log("  gasUsed          :", rc.gasUsed.toString());
  console.log("  lastResult       :", lastResult, "verifyCount:", verifyCount.toString());

  if (!lastResult) throw new Error("on-chain verifyAndRecord returned false for a valid KAT");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereFalcon512Verifier",
    address,
    scheme:
      "NIST Falcon-512 (FIPS 206 / round-3) lattice signature verifier, fully on-chain: " +
      "SHAKE256 HashToPoint, 14-bit public-key decode, compressed-signature (comp_decode) decode, " +
      "negacyclic NTT multiply mod q=12289 in Z_q[x]/(x^512+1), centering, and l2-norm bound check " +
      "(||(s1,s2)||^2 <= 34034726).",
    kat: {
      source: "falcon512-KAT.rsp (Falcon round-3 NIST submission)",
      rspSha256: "dd75c946fdedef4ec46a2bee7e10c65c9126f1a839b9ced6921fd45f7354b5cd",
      vector0: {
        mlen: (kat.msg.length - 2) / 2,
        pkBytes: (kat.pk.length - 2) / 2,
        sigBytes: (kat.compsig.length - 2) / 2,
        normSq: kat.norm,
        bound: kat.bound,
      },
      referenceVerify: "crypto_sign_open rc=0 (reference C accepts vector 0)",
    },
    liveVerifyValid: validView,
    liveVerifyTamperedRejected: !validTamper,
    liveVerifyVector1Valid: valid1,
    onChainVerifyTx: rc.hash,
    onChainVerifyBlock: rc.blockNumber,
    onChainVerifyGasUsed: rc.gasUsed.toString(),
    onChainResult: lastResult,
    deployTx: deployTx.hash,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    supersedes: {
      contract: "AereLatticeVerifier",
      note: "n=64 demo ring-arithmetic core; this is the spec-complete Falcon-512 verifier.",
    },
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
