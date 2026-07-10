// test-sphincs-local.js
// Local (hardhat) validation of AereSphincsVerifier against ALL 14 official NIST
// FIPS 205 ACVP SLH-DSA-sigVer vectors (test group 31: SLH-DSA-SHA2-128s, internal),
// plus explicit byte-flip tamper cases, plus a verify() gas measurement vs EIP-7825.
//
//   node --stack-size=8000 --max-old-space-size=8192 \
//     ./node_modules/hardhat/internal/cli/bootstrap.js run scripts/test-sphincs-local.js
const { ethers } = require("hardhat");
const kat = require("../test/fixtures/sphincs-sha2-128s-acvp-tg31.json");
const EIP7825_CAP = 16777216n;

function flip(hex, i) {
  const b = ethers.getBytes(hex);
  b[i] ^= 0x01;
  return ethers.hexlify(b);
}

async function main() {
  const F = await ethers.getContractFactory("AereSphincsVerifier");
  const v = await F.deploy();
  await v.waitForDeployment();
  console.log("deployed local:", await v.getAddress());
  console.log("paramSet:", await v.paramSet());

  let allMatch = true;
  for (const t of kat.tests) {
    const got = await v.verify(t.pk, t.message, t.signature);
    const match = got === t.expectedPass;
    if (!match) allMatch = false;
    console.log(`${match ? "OK " : "XX "} tc${t.tcId} expected=${t.expectedPass} got=${got} (${t.reason})`);
  }
  console.log("ALL 14 ACVP MATCH:", allMatch);
  if (!allMatch) throw new Error("an ACVP vector did not match expected");

  const valid = kat.tests.find((t) => t.expectedPass);
  const acc = await v.verify(valid.pk, valid.message, valid.signature);
  const rFors = await v.verify(valid.pk, valid.message, flip(valid.signature, 20)); // inside SIG_FORS
  const rHt = await v.verify(valid.pk, valid.message, flip(valid.signature, 3000)); // inside SIG_HT
  const rR = await v.verify(valid.pk, valid.message, flip(valid.signature, 0)); // inside R
  const rMsg = await v.verify(valid.pk, flip(valid.message, 0), valid.signature);
  console.log(`byte-flip on valid tc${valid.tcId}: accept=${acc} rejFORS=${rFors} rejHT=${rHt} rejR=${rR} rejMsg=${rMsg}`);
  if (!acc || rFors || rHt || rR || rMsg) throw new Error("tamper demonstration failed");

  // gas of a full verify (via verifyAndRecord estimate) vs EIP-7825 cap
  const g = await v.verifyAndRecord.estimateGas(valid.pk, valid.message, valid.signature);
  console.log(`verifyAndRecord estimateGas: ${g}  EIP-7825 cap: ${EIP7825_CAP}  underCap: ${g <= EIP7825_CAP}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
