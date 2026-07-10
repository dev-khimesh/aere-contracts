// Local isolation harness: deploy AereMLDSA44Verifier on the in-process hardhat
// EVM and validate it bit-for-bit against ALL 15 official NIST ACVP TG8 vectors
// (ML-DSA-44, internal, externalMu=false), plus explicit byte-flip tamper cases.
const { ethers } = require("hardhat");
const kat = require("../test/fixtures/mldsa44-acvp-tg8.json");

async function main() {
  const F = await ethers.getContractFactory("AereMLDSA44Verifier");
  const v = await F.deploy();
  await v.waitForDeployment();
  console.log("deployed at", await v.getAddress());

  // EDR EVM leaks memory across many heavy calls in one process; run a subset per
  // process via MLDSA_IDX (comma-separated 0-based indices) to avoid the OOM.
  const idxEnv = process.env.MLDSA_IDX;
  const subset = idxEnv
    ? idxEnv.split(",").map((s) => kat.tests[parseInt(s, 10)])
    : kat.tests;

  let pass = 0;
  let gasReported = process.env.SKIP_GAS === "1";
  for (const t of subset) {
    const got = await v.verify.staticCall(t.pk, t.message, t.signature);
    const ok = got === t.expectedPass;
    if (ok) pass++;
    console.log(
      `${ok ? "OK " : "XX "} tc ${t.tcId}  expected=${t.expectedPass} got=${got}  (${t.reason})`
    );
    if (!gasReported && t.expectedPass) {
      const g = await v.verify.estimateGas(t.pk, t.message, t.signature);
      console.log(`     estimateGas(verify) = ${g.toString()}`);
      gasReported = true;
    }
  }
  console.log(`\n${pass}/${subset.length} match official ACVP expected results`);

  if (process.env.SKIP_TAMPER === "1") {
    console.log(pass === subset.length ? "SUBSET OK" : "SUBSET FAILED");
    process.exit(pass === subset.length ? 0 : 1);
  }

  // explicit byte-flip tamper demonstrations on a valid case
  const valid = kat.tests.find((t) => t.expectedPass);
  const flip = (hex, i) => {
    const b = ethers.getBytes(hex);
    b[i] ^= 0x01;
    return ethers.hexlify(b);
  };
  const tamperCtilde = await v.verify.staticCall(valid.pk, valid.message, flip(valid.signature, 5));
  const tamperZ = await v.verify.staticCall(valid.pk, valid.message, flip(valid.signature, 100));
  const tamperMsg = await v.verify.staticCall(valid.pk, flip(valid.message, 0), valid.signature);
  console.log("tamper c~   ->", tamperCtilde, "(want false)");
  console.log("tamper z    ->", tamperZ, "(want false)");
  console.log("tamper msg  ->", tamperMsg, "(want false)");

  const allGood =
    pass === kat.tests.length && !tamperCtilde && !tamperZ && !tamperMsg;
  console.log(allGood ? "\nALL CHECKS PASSED" : "\nCHECKS FAILED");
  process.exit(allGood ? 0 : 1);
}
main().catch((e) => { console.error(e.message ? e.message.slice(0, 500) : e); process.exit(1); });
