const hre = require("hardhat");
const crypto = require("crypto");

async function main() {
  const [s] = await hre.ethers.getSigners();
  const Probe = await hre.ethers.getContractFactory("P256Probe");
  const probe = await Probe.deploy();
  await probe.waitForDeployment();
  console.log("Probe deployed at", await probe.getAddress());

  // Generate fresh keypair + signature
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const xy = pubDer.subarray(pubDer.length - 64);
  const x = "0x" + xy.subarray(0, 32).toString("hex");
  const y = "0x" + xy.subarray(32, 64).toString("hex");

  const msg = crypto.randomBytes(32);
  const sig = crypto.sign(null, msg, { key: privateKey, dsaEncoding: "ieee-p1363" });
  const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
  let r = BigInt("0x" + sig.subarray(0,32).toString("hex"));
  let sv = BigInt("0x" + sig.subarray(32,64).toString("hex"));
  if (sv > N/2n) sv = N - sv;

  console.log(`msgHash: 0x${msg.toString("hex")}`);
  console.log(`r: ${r}`);
  console.log(`s: ${sv}`);
  console.log(`x: ${x}`);
  console.log(`y: ${y}`);

  const result = await probe.probe(
    "0x" + msg.toString("hex"),
    "0x" + r.toString(16).padStart(64,"0"),
    "0x" + sv.toString(16).padStart(64,"0"),
    x, y
  );
  console.log(`\ncallOk: ${result.callOk}`);
  console.log(`ret length: ${(result.ret.length - 2) / 2} bytes`);
  console.log(`ret: ${result.ret}`);

  if (result.ret === "0x") {
    console.log("\n❌ Precompile at 0x100 returned EMPTY. Either:");
    console.log("   1. Precompile rejected the signature (it's invalid)");
    console.log("   2. Precompile is not present on this chain (returns 0x for non-existent addresses)");
  } else if (result.ret === "0x0000000000000000000000000000000000000000000000000000000000000001") {
    console.log("\n✅ Precompile says VALID — RIP-7951 is live");
  } else {
    console.log("\n⚠️  Unexpected return value");
  }

  // Also try with a known-INVALID signature to see if the precompile distinguishes
  const result2 = await probe.probe(
    "0x" + msg.toString("hex"),
    "0x1111111111111111111111111111111111111111111111111111111111111111", // bad r
    "0x" + sv.toString(16).padStart(64,"0"),
    x, y
  );
  console.log(`\nWith intentionally bad r:`);
  console.log(`  ret: ${result2.ret}`);
  console.log(`  (if precompile exists, this should ALSO return empty)`);
}

main().catch(e => { console.error(e); process.exit(1); });
