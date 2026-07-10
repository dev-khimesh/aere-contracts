// Tier 1.15 — End-to-end passkey signing test on chain 2800
//
// Generates a fresh P-256 keypair in Node, manufactures a WebAuthn assertion
// (authenticatorData + clientDataJSON + secp256r1 signature) over a real challenge,
// then submits it to the deployed AerePasskeyAccount via the factory.
//
// If the AERE chain's RIP-7951 precompile works AND our WebAuthn library + account
// logic is right, this transaction succeeds and the inner call executes.

const hre = require("hardhat");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Read deployment record.
const deploy = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "passkey-stack.json")));
const FACTORY = deploy.aerePasskeyAccountFactory;

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Generate P-256 keypair and extract raw (x, y) for the public key.
function genP256() {
  // Use KeyObject (not DER buffer) so we can pass it to crypto.sign directly.
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  // Export the public key to extract uncompressed (x, y).
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const xy = pubDer.subarray(pubDer.length - 64);
  const x = "0x" + xy.subarray(0, 32).toString("hex");
  const y = "0x" + xy.subarray(32, 64).toString("hex");
  return { privateKey, x, y };
}

// secp256r1 curve order — for low-s normalisation (malleability guard).
const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

// Sign a 32-byte hash with the P-256 private key, returning low-s (r, s) as hex.
function signLowS(privateKey, msgHash) {
  // Node's crypto.sign on a SubtleCrypto-style P-256 key produces an ASN.1 DER signature
  // when called with a P-256 KeyObject and a digest algorithm. We compute the digest first
  // and sign raw (no extra hashing) by using crypto.createSign — but that does its own digest.
  // Simpler: use crypto.sign with sha256, where the input we sign is the preimage of msgHash.
  // But we already HAVE msgHash, not a preimage. So we need to sign-prehashed.
  //
  // Node has crypto.sign(null, prehashed, key) when key is a "raw" type — but P-256 ECDSA
  // requires a digest algorithm. Workaround: use the experimental dsaEncoding="ieee-p1363"
  // option to get fixed-length 64-byte (r||s) output, and pass the hash as the data with
  // crypto.sign(null, hash, key, {dsaEncoding: "ieee-p1363"}). That requires the key to be
  // imported as raw. For simplicity, sign sha256(msgHash) and ignore — that's wrong.
  //
  // Correct approach: use crypto.createSign("SHA256") on the PREIMAGE. The challenge here
  // is that msgHash is sha256(authenticatorData || sha256(clientDataJSON)), so we need
  // the SIGNATURE to be ECDSA over msgHash — which means our "data being signed" by
  // crypto.sign must hash TO msgHash. The simplest way: pass msgHash as the data and use
  // a "null" digest, which Node supports via crypto.sign(undefined, msgHash, key).
  // privateKey is a KeyObject. Use createSign("SHA256") + update + sign — but that
  // double-hashes. We need to sign msgHash directly (it's already a hash).
  //
  // Node 18+ supports crypto.sign(null, prehashed, key) when key has dsaEncoding param —
  // but the "null" digest argument only works if the algorithm permits prehashing.
  // ECDSA does, via the {dsaEncoding} option. The previous error was due to KeyObject
  // not being passed (we passed a DER buffer). Now privateKey IS a KeyObject.
  const sig = crypto.sign(null, msgHash, { key: privateKey, dsaEncoding: "ieee-p1363" });
  // sig is 64 bytes: r(32) || s(32)
  let r = BigInt("0x" + sig.subarray(0, 32).toString("hex"));
  let s = BigInt("0x" + sig.subarray(32, 64).toString("hex"));
  if (s > N / 2n) s = N - s;
  return {
    r: "0x" + r.toString(16).padStart(64, "0"),
    s: "0x" + s.toString(16).padStart(64, "0"),
  };
}

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  console.log(`Test signer: ${deployer.address}`);
  console.log(`Factory:     ${FACTORY}\n`);

  // === 1. Generate a fresh "passkey" keypair ===
  console.log("=== 1. Generate P-256 keypair (simulated passkey) ===");
  const kp = genP256();
  console.log(`  pubX: ${kp.x}`);
  console.log(`  pubY: ${kp.y}\n`);

  // === 2. Compute counterfactual account address ===
  const factory = await hre.ethers.getContractAt("AerePasskeyAccountFactory", FACTORY);
  const salt = Date.now(); // unique per run
  const accountAddr = await factory.predictAddress(kp.x, kp.y, salt);
  console.log(`=== 2. Account address (counterfactual) ===`);
  console.log(`  ${accountAddr}\n`);

  // === 3. Deploy the account ===
  console.log("=== 3. Deploy account via factory ===");
  let tx = await factory.createAccount(kp.x, kp.y, salt);
  let rc = await tx.wait();
  console.log(`  tx: ${tx.hash}  block: ${rc.blockNumber}  gas: ${rc.gasUsed}\n`);

  // === 4. Fund the account so it can pay for the inner call's value ===
  const fundAmount = hre.ethers.parseEther("0.001");
  console.log(`=== 4. Fund account with ${hre.ethers.formatEther(fundAmount)} AERE ===`);
  tx = await deployer.sendTransaction({ to: accountAddr, value: fundAmount });
  await tx.wait();
  console.log(`  funded.\n`);

  // === 5. Construct an inner call: send 0.0001 AERE to a random address ===
  const account = await hre.ethers.getContractAt("AerePasskeyAccount", accountAddr);
  const target = "0x000000000000000000000000000000000000dEaD"; // burn address
  const value = hre.ethers.parseEther("0.0001");
  const data = "0x";
  const nonce = await account.nonce();
  console.log(`=== 5. Build challenge for execute() ===`);
  console.log(`  target: ${target}`);
  console.log(`  value:  ${hre.ethers.formatEther(value)} AERE`);
  console.log(`  nonce:  ${nonce}`);

  // The challenge is what the passkey signs.
  const challenge = await account.getExecuteChallenge(target, value, data, nonce);
  console.log(`  challenge: ${challenge}\n`);

  // === 6. Manufacture WebAuthn assertion ===
  // 6a. Build clientDataJSON with the challenge.
  const challengeBuf = Buffer.from(challenge.slice(2), "hex");
  const challengeB64 = base64url(challengeBuf);
  const clientDataJSON = JSON.stringify({
    type: "webauthn.get",
    challenge: challengeB64,
    origin: "https://wallet.aere.network",
    crossOrigin: false,
  });
  const typeIndex = clientDataJSON.indexOf('"type":"webauthn.get"');
  const challengeIndex = clientDataJSON.indexOf('"challenge":"' + challengeB64 + '"');

  // 6b. Build authenticatorData: rpIdHash(32) || flags(1) || signCount(4).
  //     Flags = 0x05 = UP (0x01) | UV (0x04).
  const rpIdHash = crypto.createHash("sha256").update("wallet.aere.network").digest();
  const authenticatorData = Buffer.concat([
    rpIdHash,
    Buffer.from([0x05]),
    Buffer.from([0, 0, 0, 1]), // signCount = 1
  ]);

  // 6c. Build the data the signer will hash+sign.
  //     Per WebAuthn: signed digest = sha256(authenticatorData || sha256(clientDataJSON))
  //     Node's crypto.sign('sha256', data, ...) computes sha256(data) THEN signs that —
  //     so we feed Node `authenticatorData || sha256(clientDataJSON)` and it produces a
  //     signature over the exact digest the precompile will check.
  const clientDataHash = crypto.createHash("sha256").update(clientDataJSON).digest();
  const dataToSign = Buffer.concat([authenticatorData, clientDataHash]);
  const msgHash = crypto.createHash("sha256").update(dataToSign).digest(); // for logging only

  // 6d. Sign — let Node hash with sha256 internally.
  const sigRaw = crypto.sign("sha256", dataToSign, { key: kp.privateKey, dsaEncoding: "ieee-p1363" });
  let rB = BigInt("0x" + sigRaw.subarray(0,32).toString("hex"));
  let sB = BigInt("0x" + sigRaw.subarray(32,64).toString("hex"));
  if (sB > N / 2n) sB = N - sB;
  const sig = {
    r: "0x" + rB.toString(16).padStart(64, "0"),
    s: "0x" + sB.toString(16).padStart(64, "0"),
  };
  console.log(`=== 6. WebAuthn assertion manufactured ===`);
  console.log(`  authenticatorData: 0x${authenticatorData.toString("hex")}`);
  console.log(`  clientDataJSON:    ${clientDataJSON}`);
  console.log(`  challengeIndex:    ${challengeIndex}`);
  console.log(`  typeIndex:         ${typeIndex}`);
  console.log(`  r: ${sig.r}`);
  console.log(`  s: ${sig.s}\n`);

  // === 7. Submit execute() ===
  console.log(`=== 7. Submit account.execute() ===`);
  const auth = {
    authenticatorData: "0x" + authenticatorData.toString("hex"),
    clientDataJSON: clientDataJSON,
    challengeIndex: challengeIndex,
    typeIndex: typeIndex,
    r: sig.r,
    s: sig.s,
  };
  tx = await account.execute(auth, target, value, data);
  rc = await tx.wait();
  console.log(`  tx: ${tx.hash}  block: ${rc.blockNumber}  gas: ${rc.gasUsed}`);

  const ev = rc.logs.map(l => { try { return account.interface.parseLog(l); } catch { return null; } }).find(p => p && p.name === "Executed");
  if (!ev) throw new Error("no Executed event");
  console.log(`  Executed(nonce=${ev.args.nonce}, target=${ev.args.target}, value=${hre.ethers.formatEther(ev.args.value)} AERE)`);
  const newNonce = await account.nonce();
  console.log(`  account.nonce() = ${newNonce}`);

  console.log(`\n✅ Real P-256 signature verified on chain 2800 via RIP-7951 precompile.`);
  console.log(`   Account: ${accountAddr}`);
  console.log(`   Tx:      ${tx.hash}`);
}

main().catch(e => { console.error(e); process.exit(1); });
