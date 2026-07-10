const hre = require("hardhat");
const crypto = require("crypto");

async function main() {
  const Probe = await hre.ethers.getContractFactory("GasProbe");
  const probe = await Probe.deploy();
  await probe.waitForDeployment();
  console.log("GasProbe deployed at", await probe.getAddress());

  // Build a valid 160-byte input
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const msg = crypto.randomBytes(32);
  const sig = crypto.sign(null, msg, { key: privateKey, dsaEncoding: "ieee-p1363" });
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const xy = pubDer.subarray(pubDer.length - 64);
  const input = Buffer.concat([msg, sig, xy]);
  const inputHex = "0x" + input.toString("hex");

  console.log("Input (160 bytes):", inputHex.length, "chars");

  // Test multiple candidate precompile addresses
  const candidates = [
    "0x0000000000000000000000000000000000000007", // alt_bn128 add — known existing precompile (different format → error)
    "0x0000000000000000000000000000000000000014", // RIP-7951 candidate 1
    "0x0000000000000000000000000000000000000100", // RIP-7951 candidate 2
    "0x0000000000000000000000000000000000000013", // adjacent
    "0x0000000000000000000000000000000000000015", // adjacent
    "0x0000000000000000000000000000000000000016", // adjacent
    "0x0000000000000000000000000000000000000017", // adjacent
    "0x000000000000000000000000000000000000000a", // also seen in some specs
  ];

  for (const addr of candidates) {
    try {
      const r = await probe.probe(addr, inputHex);
      console.log(`  ${addr.slice(0,8)}…${addr.slice(-4)}  gasUsed=${r.gasUsed}  ok=${r.ok}  retLen=${(r.ret.length-2)/2}`);
    } catch (e) {
      console.log(`  ${addr}  ERROR: ${e.shortMessage || e.message}`);
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });
