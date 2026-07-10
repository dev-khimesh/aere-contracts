// Deploy AereLatticeVerifier (Falcon/Dilithium-family lattice core) and verify a
// valid short-vector lattice signature LIVE on chain 2800.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const E = hre.ethers;
const Q = 12289, N = 64;

function ringMul(a, b) {
  const t = new Array(N).fill(0);
  for (let i = 0; i < N; i++) { if (!a[i]) continue; for (let j = 0; j < N; j++) {
    const p = (a[i] * b[j]) % Q; const k = i + j;
    if (k < N) t[k] = (t[k] + p) % Q; else t[k - N] = (t[k - N] + Q - p) % Q;
  } } return t;
}
const short = () => Array.from({ length: N }, () => (((Math.floor(Math.random() * 7) - 3) % Q) + Q) % Q);
const randPoly = () => Array.from({ length: N }, () => Math.floor(Math.random() * Q));

async function main() {
  const [deployer] = await E.getSigners();
  const V = await E.getContractFactory("AereLatticeVerifier");
  const v = await V.deploy(); await v.waitForDeployment();
  const addr = await v.getAddress();
  console.log("AereLatticeVerifier:", addr);

  const s1 = short(), s2 = short(), h = randPoly();
  const c = ringMul(s2, h).map((tv, i) => (s1[i] + tv) % Q);
  const s2b = short(), tb = ringMul(s2b, h);
  const forgedS1 = c.map((cv, i) => ((cv - tb[i]) % Q + Q) % Q);

  const ok = await v.verify(h, c, s1, s2, 20000);
  const forged = await v.verify(h, c, forgedS1, s2b, 20000);
  console.log("live verify(short valid)   :", ok, ok ? "✅" : "❌");
  console.log("live verify(not-short forge):", forged, forged === false ? "✅ (rejected)" : "❌");

  const rec = { chainId: 2800, contract: "AereLatticeVerifier", address: addr,
    scheme: "Lattice PQC verification core — negacyclic ring Z_q[x]/(x^n+1), q=12289, n=64 demo (Falcon uses 512/1024 via NTT)",
    note: "The math heart of Falcon/Dilithium verification on-chain (ring arithmetic + short-vector norm bound). NOT a spec-complete NIST Falcon-512 verifier — that needs SHAKE HashToPoint + compressed decoding + KAT validation.",
    liveVerifyValid: ok, liveVerifyForgeRejected: forged === false, deployer: deployer.address, deployedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "lattice-verifier.json"), JSON.stringify(rec, null, 2));
  console.log("wrote deployments/lattice-verifier.json");
}
main().catch(e => { console.error(e); process.exit(1); });
