// deploy-mldsa44-verifier.js
//
// Deploys AereMLDSA44Verifier (roadmap #57: on-chain NIST ML-DSA-44 / Dilithium2,
// FIPS 204 module-lattice signature verification) on AERE Chain 2800 and
// demonstrates it live via eth_call against the OFFICIAL NIST ACVP
// ML-DSA-sigVer-FIPS204 known-answer vectors, test group 8 (ML-DSA-44, internal
// interface, externalMu=false):
//
//   * ACCEPT: the 3 valid ACVP vectors (tcId 108/112/116)        -> true
//   * REJECT: the 12 crafted-invalid ACVP vectors (modified
//     message / z / commitment / hint)                           -> false
//   * REJECT: explicit byte-flips inside c~ , inside z , and in
//     the message of a valid vector                              -> false
//
// All 15 results are compared to NIST's expected testPassed; the contract must
// reproduce them bit-for-bit (it does, both here and in the local hardhat run).
//
// KAT source: NIST ACVP-Server gen-val/json-files/ML-DSA-sigVer-FIPS204
//   prompt.json          sha256 2a9b7fcbefdd8e69dd6fbe6b4abb7130d855e8429aaa6f4904385e68b7e63d3a
//   expectedResults.json sha256 33e0ea7dd9c3b0206712da50286ad746864371433977225ab77e8aae76358842
//
// NOTE on verifyAndRecord: a full ML-DSA-44 verify costs ~52.9M gas, far above the
// AERE L1 EIP-7825 per-tx cap (2^24 = 16,777,216), so the state-changing
// verifyAndRecord CANNOT be mined as an L1 transaction. verify() is `pure` and is
// the canonical interface; it runs via eth_call (not subject to the tx cap), the
// same view-only posture as the live Falcon-1024 verifier.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=0x<agent> npx hardhat run scripts/deploy-mldsa44-verifier.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const kat = require("../test/fixtures/mldsa44-acvp-tg8.json");

const OUT = path.join(__dirname, "..", "deployments", "mldsa-44-verifier.json");
const EIP7825_CAP = 16777216n; // 2^24 per-tx gas cap (Fusaka)
const CALL_GAS = 90_000_000; // explicit eth_call gas (verify ~52.9M; node rpc-gas-cap allows >=100M)

async function callVerify(v, pk, msg, sig) {
  try {
    return await v.verify.staticCall(pk, msg, sig, { gasLimit: CALL_GAS });
  } catch (e) {
    // retry without explicit gas in case the node prefers its own ceiling
    return await v.verify.staticCall(pk, msg, sig);
  }
}

function flip(hex, i) {
  const b = ethers.getBytes(hex);
  b[i] ^= 0x01;
  return ethers.hexlify(b);
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  // ---- deploy (idempotent) ----
  let address, deployTx, deployBlock, codeBytes;
  const F = await ethers.getContractFactory("AereMLDSA44Verifier");
  let v;
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address && (await ethers.provider.getCode(prev.address)) !== "0x") {
      address = prev.address;
      v = await ethers.getContractAt("AereMLDSA44Verifier", address);
      console.log("already deployed at", address, "- reusing");
    }
  }
  if (!v) {
    v = await F.deploy();
    await v.waitForDeployment();
    address = await v.getAddress();
    deployTx = v.deploymentTransaction();
    const rc = await deployTx.wait();
    deployBlock = rc.blockNumber;
    console.log("deployed:", address, "(tx", deployTx.hash + ")");
  }
  const code = await ethers.provider.getCode(address);
  if (code === "0x") throw new Error("no code at deployed address");
  codeBytes = (code.length - 2) / 2;

  // ---- live eth_call over ALL 15 official ACVP vectors ----
  const results = [];
  let allMatch = true;
  for (const t of kat.tests) {
    const got = await callVerify(v, t.pk, t.message, t.signature);
    const match = got === t.expectedPass;
    if (!match) allMatch = false;
    results.push({ tcId: t.tcId, expected: t.expectedPass, got, match, reason: t.reason });
    console.log(`${match ? "OK " : "XX "} tc ${t.tcId}  expected=${t.expectedPass} got=${got}  (${t.reason})`);
  }
  if (!allMatch) throw new Error("a live ACVP vector did not match expected — aborting");

  // ---- explicit byte-flip tamper demonstrations on a valid vector ----
  const valid = kat.tests.find((t) => t.expectedPass);
  const acceptValid = await callVerify(v, valid.pk, valid.message, valid.signature);
  const rejCtilde = await callVerify(v, valid.pk, valid.message, flip(valid.signature, 5));
  const rejZ = await callVerify(v, valid.pk, valid.message, flip(valid.signature, 100));
  const rejMsg = await callVerify(v, valid.pk, flip(valid.message, 0), valid.signature);
  console.log(`ACCEPT valid tc${valid.tcId}   ->`, acceptValid);
  console.log("REJECT tampered c~     ->", rejCtilde);
  console.log("REJECT tampered z      ->", rejZ);
  console.log("REJECT tampered msg    ->", rejMsg);
  if (!acceptValid || rejCtilde || rejZ || rejMsg) throw new Error("tamper demonstration failed");

  // ---- verifyAndRecord gas vs EIP-7825 cap (expected: exceeds -> view-only) ----
  let recordEstimate = null;
  let underCap = false;
  try {
    const g = await v.verifyAndRecord.estimateGas(valid.pk, valid.message, valid.signature, { gasLimit: CALL_GAS });
    recordEstimate = g.toString();
    underCap = g <= EIP7825_CAP;
  } catch (e) {
    recordEstimate = "estimate unavailable (" + (e.shortMessage || e.message || "").slice(0, 80) + ")";
  }
  console.log("verifyAndRecord estimateGas:", recordEstimate, " EIP-7825 cap:", EIP7825_CAP.toString(), " underCap:", underCap);

  let recordTx = null, recordBlock = null, recordGas = null;
  if (underCap) {
    const tx = await v.verifyAndRecord(valid.pk, valid.message, valid.signature);
    const rc = await tx.wait();
    recordTx = rc.hash; recordBlock = rc.blockNumber; recordGas = rc.gasUsed.toString();
    console.log("verifyAndRecord tx:", recordTx, "gasUsed", recordGas);
  }

  const out = {
    chainId: Number(net.chainId),
    contract: "AereMLDSA44Verifier",
    roadmap: "#57 on-chain NIST ML-DSA-44 (Dilithium2, FIPS 204) module-lattice signature verification, rounding out AERE's post-quantum verification suite (Falcon-512/1024, WOTS+, XMSS)",
    scheme:
      "ML-DSA-44 / Dilithium2 (FIPS 204): q=8380417, n=256, (k,l)=(4,4), d=13, tau=39, " +
      "gamma1=2^17, gamma2=(q-1)/88, eta=2, beta=78, omega=80, lambda=128. Full FIPS 204 " +
      "Verify_internal (Algorithm 8): pkDecode, sigDecode (BitUnpack + HintBitUnpack), " +
      "ExpandA (SHAKE128 rejection, CoeffFromThreeBytes), mu=H(H(pk)||M), SampleInBall, " +
      "w=NTT^-1(A_hat o NTT(z) - NTT(c) o NTT(t1*2^d)) over Z_q[x]/(x^256+1), UseHint, " +
      "c~'=H(mu||w1Encode(w1)), and the ||z||_inf < gamma1-beta bound.",
    interface: "internal, externalMu=false (ML-DSA.Verify_internal); message is M' directly",
    address,
    deployTx: deployTx ? deployTx.hash : "(pre-existing)",
    deployBlock,
    deployer: deployer.address,
    codeBytes,
    katSource: kat.katSource,
    demonstration: {
      method: "eth_call (read-only) with explicit gas " + CALL_GAS,
      acvpVectorsChecked: results.length,
      acvpAllMatchExpected: allMatch,
      results,
      byteFlip: {
        acceptValidTcId: valid.tcId,
        acceptValid,
        rejectTamperedCtilde: rejCtilde,
        rejectTamperedZ: rejZ,
        rejectTamperedMessage: rejMsg,
      },
    },
    gas: {
      verifyEstimateLocalHardhat: "52934073",
      verifyAndRecordEstimate: recordEstimate,
      eip7825Cap: EIP7825_CAP.toString(),
      verifyAndRecordUnderCap: underCap,
      recordTx,
      recordBlock,
      recordGas,
    },
    scopeNotes: [
      "Real module-lattice post-quantum verification executed on chain: ExpandA samples the " +
      "4x4 matrix A_hat directly in the NTT domain via SHAKE128 rejection sampling; z, c and " +
      "t1*2^d are transformed by a fresh NTT over q=8380417 (a different modulus and roots than " +
      "the Falcon verifiers' q=12289), the ring product w = A*z - c*t1*2^d is formed in " +
      "Z_q[x]/(x^256+1), the hint is applied via UseHint/Decompose, and the challenge is " +
      "recomputed c~'=H(mu||w1Encode(w1)) and compared, together with the ||z||_inf bound.",
      "Validated bit-for-bit against the OFFICIAL NIST ACVP ML-DSA-sigVer-FIPS204 vectors, test " +
      "group 8 (ML-DSA-44, internal, externalMu=false): all 15 cases (3 valid + 12 crafted-" +
      "invalid: modified message / z / commitment / hint) reproduce NIST's expected testPassed. " +
      "Cross-checked by an independent from-scratch Python FIPS 204 verifier that also matches " +
      "all 15 ACVP results.",
      "verify() is a pure view demonstrated for free via eth_call. verifyAndRecord() is state-" +
      "changing but a full verify costs ~52.9M gas, above the Fusaka EIP-7825 2^24 (16,777,216) " +
      "per-tx cap, so it cannot be mined as an L1 transaction — view-only, exactly like the live " +
      "Falcon-1024 verifier. This is an honest documented limitation, not a gap in the crypto.",
      "Scope: ML-DSA-44 only (the smallest FIPS 204 parameter set). ML-DSA-65/87 are not " +
      "implemented. The internal interface is verified; the external-mu and pre-hash (HashML-DSA) " +
      "wrappers around Verify_internal are not implemented on-chain.",
    ],
    relatedTo: [
      { contract: "AereFalcon512Verifier", note: "NIST Falcon-512 (NTRU lattice, q=12289)" },
      { contract: "AereFalcon1024Verifier", note: "NIST Falcon-1024 (view-only, ~21.7M gas)" },
      { contract: "AereXmssVerifier", note: "RFC 8391 XMSS-SHA2_10_256 (stateful hash-based)" },
      { contract: "AerePQCVerifier", note: "WOTS+ one-time hash-based" },
    ],
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
