// Build-all #3: deploy AerePQCVerifier (WOTS+ post-quantum signature verifier)
// and PROVE it works live on chain 2800 by verifying a real WOTS+ signature.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const E = hre.ethers;

function chain(x, count) { for (let i = 0; i < count; i++) x = E.keccak256(x); return x; }
function digits(mHex) {
  const m = E.getBytes(mHex); const d = new Array(67); let csum = 0;
  for (let i = 0; i < 32; i++) { const b = m[i], hi = b >> 4, lo = b & 0x0f; d[2 * i] = hi; d[2 * i + 1] = lo; csum += (15 - hi) + (15 - lo); }
  d[64] = (csum >> 8) & 0x0f; d[65] = (csum >> 4) & 0x0f; d[66] = csum & 0x0f; return d;
}

async function main() {
  const [deployer] = await E.getSigners();
  const V = await E.getContractFactory("AerePQCVerifier");
  const v = await V.deploy();
  await v.waitForDeployment();
  const addr = await v.getAddress();
  console.log("AerePQCVerifier:", addr);

  // Generate a real WOTS+ keypair + signature, verify LIVE on-chain.
  const sk = []; for (let i = 0; i < 67; i++) sk.push(E.hexlify(E.randomBytes(32)));
  const compressedPK = E.keccak256(E.concat(sk.map(s => chain(s, 15))));
  const msgHash = E.keccak256(E.toUtf8Bytes("AERE verifies post-quantum signatures on-chain, 2026-07-07"));
  const sig = sk.map((s, i) => chain(s, digits(msgHash)[i]));

  const ok = await v.verify(msgHash, sig, compressedPK);
  const forged = await v.verify(E.keccak256(E.toUtf8Bytes("forged")), sig, compressedPK);
  console.log("live verify(valid)  :", ok, ok ? "✅" : "❌");
  console.log("live verify(forged) :", forged, forged === false ? "✅ (correctly rejected)" : "❌");

  const rec = { chainId: 2800, contract: "AerePQCVerifier", address: addr,
    scheme: "WOTS+ (Winternitz, n=32 keccak, w=16, len=67) — hash-based post-quantum OTS",
    note: "The chain natively verifies a post-quantum signature (quantum-resistant; security rests on keccak pre-image resistance, not ECDLP). One-time; XMSS/SPHINCS+ extend it to many-time.",
    liveVerifyValid: ok, liveVerifyForgedRejected: forged === false, deployer: deployer.address, deployedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "pqc-verifier.json"), JSON.stringify(rec, null, 2));
  console.log("wrote deployments/pqc-verifier.json");
}
main().catch(e => { console.error(e); process.exit(1); });
