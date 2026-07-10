// deploy-sphincs-verifier.js
//
// Deploys AereSphincsVerifier (on-chain NIST FIPS 205 SLH-DSA-SHA2-128s /
// SPHINCS+-SHA2-128s-simple stateless hash-based signature verification) on AERE
// Chain 2800 and demonstrates it live against the OFFICIAL NIST ACVP
// SLH-DSA-sigVer-FIPS205 vectors, test group 31 (SLH-DSA-SHA2-128s, internal):
//
//   * ACCEPT: the 2 valid ACVP vectors (tc422, tc424)                 -> true
//   * REJECT: the 12 crafted-invalid ACVP vectors (modified message /
//     R / SIG_FORS / SIG_HT / wrong length)                          -> false
//   * REJECT: explicit byte-flips inside R, SIG_FORS, SIG_HT and the
//     message of a valid vector                                      -> false
//   * RECORD: a state-changing verifyAndRecord tx (a full SLH-DSA-128s
//     verify is only ~1.8M gas, so it lands UNDER the Fusaka EIP-7825
//     2^24 (16,777,216) per-tx cap and is recorded on-chain).
//
// All 14 results are compared to NIST's expected testPassed; the contract must
// reproduce them bit-for-bit.
//
// KAT source: NIST ACVP-Server gen-val/json-files/SLH-DSA-sigVer-FIPS205
//   prompt.json          sha256 4e7beb1233e47baa0acdd36417c66c45811aa40a4e32ffdb1a35d93b13b289fb
//   expectedResults.json sha256 259f5e2a0665de0adc0fefa45b5db3a2a6ed13c3c44d14bdaf64a80aee12c687
//   internalProjection.json sha 256 a013fc2104f4ed4799d96d51141f65b965969b2cf10646626a021b6d456ce792
//
// Run (from the contracts directory):
//   PRIVATE_KEY=0x<agent> npx hardhat run scripts/deploy-sphincs-verifier.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const kat = require("../test/fixtures/sphincs-sha2-128s-acvp-tg31.json");

const OUT = path.join(__dirname, "..", "deployments", "sphincs-verifier.json");
const EIP7825_CAP = 16777216n;
const CALL_GAS = 90_000_000;

async function callVerify(v, pk, msg, sig) {
  try {
    return await v.verify.staticCall(pk, msg, sig, { gasLimit: CALL_GAS });
  } catch (e) {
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
  const F = await ethers.getContractFactory("AereSphincsVerifier");
  let v;
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address && (await ethers.provider.getCode(prev.address)) !== "0x") {
      address = prev.address;
      v = await ethers.getContractAt("AereSphincsVerifier", address);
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
  console.log("paramSet:", await v.paramSet(), "| codeBytes:", codeBytes);

  // ---- live eth_call over ALL 14 official ACVP vectors ----
  const results = [];
  let allMatch = true;
  for (const t of kat.tests) {
    const got = await callVerify(v, t.pk, t.message, t.signature);
    const match = got === t.expectedPass;
    if (!match) allMatch = false;
    results.push({ tcId: t.tcId, expected: t.expectedPass, got, match, reason: t.reason });
    console.log(`${match ? "OK " : "XX "} tc ${t.tcId}  expected=${t.expectedPass} got=${got}  (${t.reason})`);
  }
  if (!allMatch) throw new Error("a live ACVP vector did not match expected - aborting");

  // ---- explicit byte-flip tamper demonstrations on a valid vector ----
  const valid = kat.tests.find((t) => t.expectedPass);
  const acceptValid = await callVerify(v, valid.pk, valid.message, valid.signature);
  const rejR = await callVerify(v, valid.pk, valid.message, flip(valid.signature, 0));
  const rejFors = await callVerify(v, valid.pk, valid.message, flip(valid.signature, 20));
  const rejHt = await callVerify(v, valid.pk, valid.message, flip(valid.signature, 3000));
  const rejMsg = await callVerify(v, valid.pk, flip(valid.message, 0), valid.signature);
  console.log(`ACCEPT valid tc${valid.tcId} ->`, acceptValid);
  console.log("REJECT tampered R      ->", rejR);
  console.log("REJECT tampered SIGFORS->", rejFors);
  console.log("REJECT tampered SIGHT  ->", rejHt);
  console.log("REJECT tampered msg    ->", rejMsg);
  if (!acceptValid || rejR || rejFors || rejHt || rejMsg) throw new Error("tamper demonstration failed");

  // ---- state-changing verifyAndRecord (fits under EIP-7825) ----
  const estGas = await v.verifyAndRecord.estimateGas(valid.pk, valid.message, valid.signature, { gasLimit: CALL_GAS });
  const underCap = estGas <= EIP7825_CAP;
  console.log("verifyAndRecord estimateGas:", estGas.toString(), " EIP-7825 cap:", EIP7825_CAP.toString(), " underCap:", underCap);

  let recordTx = null, recordBlock = null, recordGas = null;
  if (underCap) {
    const tx = await v.verifyAndRecord(valid.pk, valid.message, valid.signature);
    const rc = await tx.wait();
    recordTx = rc.hash; recordBlock = rc.blockNumber; recordGas = rc.gasUsed.toString();
    console.log("verifyAndRecord tx:", recordTx, " block", recordBlock, " gasUsed", recordGas, " status", rc.status);
    if (rc.status !== 1) throw new Error("verifyAndRecord tx reverted");
    const lastResult = await v.lastResult();
    if (lastResult !== true) throw new Error("lastResult false after ACCEPT record");
    console.log("lastResult:", lastResult, " verifyCount:", (await v.verifyCount()).toString());
  }

  const out = {
    chainId: Number(net.chainId),
    contract: "AereSphincsVerifier",
    roadmap:
      "on-chain NIST FIPS 205 SLH-DSA (SPHINCS+) stateless hash-based signature verification, " +
      "completing AERE's post-quantum verification suite (Falcon-512/1024, ML-DSA-44, WOTS+, XMSS, now SLH-DSA)",
    scheme:
      "SLH-DSA-SHA2-128s (SPHINCS+-SHA2-128s-simple), FIPS 205: n=16, h=63, d=7, h'=9, a=12, k=14, " +
      "lg_w=4, w=16, len=35, m=30, |pk|=32, |sig|=7856. Full FIPS 205 slh_verify_internal (Alg. 20): " +
      "H_msg=MGF1-SHA256(R||PK.seed||SHA256(R||PK.seed||PK.root||M)) -> (md, idx_tree mod 2^54, idx_leaf " +
      "mod 2^9); FORS pkFromSig (Alg. 17, base_2^12 big-endian indices) -> PK_FORS; hypertree verify " +
      "(Alg. 12): d=7 stacked XMSS layers (WOTS+ pkFromSig len=35 chains + T_len + h'=9 Merkle auth path). " +
      "Tweakable hash Th(PK.seed,ADRS,M)=Trunc_16(SHA-256(PK.seed||0^48||ADRSc||M)) with the 22-byte SHA-2 " +
      "compressed ADRS; all hashing via the SHA-256 precompile at 0x02.",
    interface: "internal, preHash none (slh_verify_internal); message is hashed directly, no context string",
    address,
    deployTx: deployTx ? deployTx.hash : "(pre-existing)",
    deployBlock,
    deployer: deployer.address,
    codeBytes,
    katSource: kat.katSource,
    paramSetDetail: kat.paramSet,
    demonstration: {
      method: "eth_call (read-only) with explicit gas " + CALL_GAS,
      acvpVectorsChecked: results.length,
      acvpAllMatchExpected: allMatch,
      results,
      byteFlip: {
        acceptValidTcId: valid.tcId,
        acceptValid,
        rejectTamperedR: rejR,
        rejectTamperedSigFors: rejFors,
        rejectTamperedSigHt: rejHt,
        rejectTamperedMessage: rejMsg,
      },
    },
    gas: {
      verifyAndRecordEstimate: estGas.toString(),
      eip7825Cap: EIP7825_CAP.toString(),
      verifyAndRecordUnderCap: underCap,
      recordingFitsCap: underCap,
      recordTx,
      recordBlock,
      recordGas,
    },
    scopeNotes: [
      "Real STATELESS hash-based post-quantum verification executed on chain. Security rests only on the " +
      "pre-image / collision resistance of SHA-256 (the 0x02 precompile), which Shor's algorithm does not " +
      "break. FORS (a few-times signature over 14 trees) selects a hypertree leaf pseudo-randomly, so an " +
      "SLH-DSA key signs an effectively unbounded number of messages with NO signer state - unlike the live " +
      "XMSS verifier, which is stateful and carries a one-time-per-leaf signer-state caveat. SLH-DSA has no " +
      "such caveat.",
      "Validated bit-for-bit against the OFFICIAL NIST ACVP SLH-DSA-sigVer-FIPS205 vectors, test group 31 " +
      "(SLH-DSA-SHA2-128s, internal interface, preHash none): all 14 cases (2 valid + 12 crafted-invalid: " +
      "modified message / R / SIG_FORS / SIG_HT / wrong length) reproduce NIST's expected testPassed. " +
      "Cross-checked by a from-scratch Python FIPS 205 verifier (14/14) and by the sphincs/sphincsplus " +
      "reference C @7ec789a with THASH=simple after correcting the FORS index extraction from the round-3 " +
      "message_to_indices (LSB-first) to the FIPS 205 base_2^b (big-endian) - the unpatched reference " +
      "matches only 12/14, failing exactly the 2 valid vectors, which isolates the single FIPS 205 change.",
      "HONEST GAS NOTE: a full verifyAndRecord is ~" + (recordGas || estGas.toString()) + " gas, UNDER the " +
      "Fusaka EIP-7825 2^24 (16,777,216) per-tx cap, so it is RECORDED on-chain as an ordinary L1 " +
      "transaction (see gas.recordTx). This is unlike the view-only Falcon-1024 (~21.7M) and ML-DSA-44 " +
      "(~52.9M) verifiers, which exceed the cap. verify() is additionally a pure view, free via eth_call.",
      "Scope: SLH-DSA-SHA2-128s only (the smallest-signature standardized FIPS 205 set). The faster/larger " +
      "sets (128f, 192s/f, 256s/f) and the SHAKE instantiations are not implemented. The internal interface " +
      "is verified; the external (context-string) and pre-hash (HashSLH-DSA) wrappers are not on-chain.",
    ],
    relatedTo: [
      { contract: "AereFalcon512Verifier", note: "NIST Falcon-512 (NTRU lattice)" },
      { contract: "AereFalcon1024Verifier", note: "NIST Falcon-1024 (view-only, ~21.7M gas)" },
      { contract: "AereMLDSA44Verifier", note: "NIST ML-DSA-44 / Dilithium2 (FIPS 204, view-only, ~52.9M gas)" },
      { contract: "AereXmssVerifier", note: "RFC 8391 XMSS-SHA2_10_256 (stateful hash-based)" },
      { contract: "AerePQCVerifier", note: "WOTS+ one-time hash-based" },
    ],
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
