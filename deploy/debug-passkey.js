// Debug script — isolate WHICH check in WebAuthn.verify is failing.
// Walks through each guard one by one and reports.

const hre = require("hardhat");
const crypto = require("crypto");

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

async function main() {
  // Reuse a fresh keypair + challenge.
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const xy = pubDer.subarray(pubDer.length - 64);
  const x = "0x" + xy.subarray(0, 32).toString("hex");
  const y = "0x" + xy.subarray(32, 64).toString("hex");

  const challenge = crypto.randomBytes(32);
  console.log(`challenge (hex): 0x${challenge.toString("hex")}`);
  console.log(`challenge (b64url): ${base64url(challenge)}`);

  const clientDataJSON = JSON.stringify({
    type: "webauthn.get",
    challenge: base64url(challenge),
    origin: "https://wallet.aere.network",
    crossOrigin: false,
  });
  const typeIndex = clientDataJSON.indexOf('"type":"webauthn.get"');
  const challengeIndex = clientDataJSON.indexOf('"challenge":"' + base64url(challenge) + '"');
  console.log(`clientDataJSON: ${clientDataJSON}`);
  console.log(`typeIndex:      ${typeIndex}`);
  console.log(`challengeIndex: ${challengeIndex}`);

  const rpIdHash = crypto.createHash("sha256").update("wallet.aere.network").digest();
  const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([0x05]), Buffer.from([0,0,0,1])]);
  const clientDataHash = crypto.createHash("sha256").update(clientDataJSON).digest();
  const msgHash = crypto.createHash("sha256").update(Buffer.concat([authenticatorData, clientDataHash])).digest();

  const sigRaw = crypto.sign(null, msgHash, { key: privateKey, dsaEncoding: "ieee-p1363" });
  let r = BigInt("0x" + sigRaw.subarray(0,32).toString("hex"));
  let s = BigInt("0x" + sigRaw.subarray(32,64).toString("hex"));
  if (s > N/2n) s = N - s;
  console.log(`r=${r}, s=${s}, s<=N/2: ${s <= N/2n}`);

  // === Direct precompile test ===
  console.log(`\n=== Direct RIP-7951 precompile test at 0x100 ===`);
  console.log(`  msgHash: 0x${msgHash.toString("hex")}`);
  console.log(`  r:       0x${r.toString(16).padStart(64,"0")}`);
  console.log(`  s:       0x${s.toString(16).padStart(64,"0")}`);
  console.log(`  x:       ${x}`);
  console.log(`  y:       ${y}`);
  const callData = "0x" + msgHash.toString("hex")
    + r.toString(16).padStart(64,"0")
    + s.toString(16).padStart(64,"0")
    + x.slice(2)
    + y.slice(2);
  const result = await hre.ethers.provider.call({
    to: "0x0000000000000000000000000000000000000100",
    data: callData,
  });
  console.log(`  precompile returned: ${result}`);
  console.log(`  expected:            0x0000000000000000000000000000000000000000000000000000000000000001`);
  console.log(`  ${result === "0x0000000000000000000000000000000000000000000000000000000000000001" ? "✅ precompile says VALID" : "❌ precompile says INVALID or unreachable"}`);
}

main().catch(e => { console.error(e); process.exit(1); });
