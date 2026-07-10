// Deterministic test — fix the keys and signature, prove Node verifies, then call the precompile.
const hre = require("hardhat");
const crypto = require("crypto");

async function main() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const msg = Buffer.alloc(32, 0x42); // deterministic 32-byte hash (just 0x42 repeated)
  const sig = crypto.sign(null, msg, { key: privateKey, dsaEncoding: "ieee-p1363" });

  // Verify in Node — both ways
  const verifyOk = crypto.verify(null, msg, { key: publicKey, dsaEncoding: "ieee-p1363" }, sig);
  console.log("Node self-verify (low-s as generated):", verifyOk);

  // Extract X, Y
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const xy = pubDer.subarray(pubDer.length - 64);
  const xHex = xy.subarray(0, 32).toString("hex");
  const yHex = xy.subarray(32, 64).toString("hex");
  const rHex = sig.subarray(0, 32).toString("hex");
  const sHex = sig.subarray(32, 64).toString("hex");

  console.log("msg:", msg.toString("hex"));
  console.log("r:  ", rHex);
  console.log("s:  ", sHex);
  console.log("x:  ", xHex);
  console.log("y:  ", yHex);

  // Send raw 160 bytes to precompile via eth_call
  const callData = "0x" + msg.toString("hex") + rHex + sHex + xHex + yHex;
  console.log("\ncalldata len bytes:", (callData.length - 2) / 2);

  for (const addr of ["0x0000000000000000000000000000000000000100",
                      "0x0000000000000000000000000000000000000014",
                      "0x0000000000000000000000000000000000000007"]) {
    const r = await hre.ethers.provider.call({ to: addr, data: callData });
    console.log(`  ${addr} → ${r}`);
  }

  // Also try with low-s normalised
  const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
  let sBig = BigInt("0x" + sHex);
  if (sBig > N/2n) {
    sBig = N - sBig;
    const sLow = sBig.toString(16).padStart(64, "0");
    const cd2 = "0x" + msg.toString("hex") + rHex + sLow + xHex + yHex;
    console.log("\nWith low-s normalised:");
    const r = await hre.ethers.provider.call({ to: "0x0000000000000000000000000000000000000100", data: cd2 });
    console.log(`  0x100 → ${r}`);
  } else {
    console.log("\n(sig already low-s)");
  }
}

main().catch(e => { console.error(e); process.exit(1); });
