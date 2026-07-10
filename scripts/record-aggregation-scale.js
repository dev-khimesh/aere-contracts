// record-aggregation-scale.js
//
// Records the SCALED recursive SP1 aggregation (8+ real child proofs folded into
// ONE Groth16 proof) on the EXISTING AereProofAggregator at
// 0x6a260238890E740dB12b371E0C5d17a2470F84C5 (chain 2800, owner = Foundation).
//
// recordAggregation is PERMISSIONLESS, so no Foundation signature is needed:
// the contract itself recomputes the composite from the supplied inner digests,
// requires it to equal the proof's committed 32-byte public values, then calls
// the live SP1VerifierGateway (0x9ca479C8c52C0EbB4599319a36a5a017BCC70628,
// selector 0x4388a21c), which reverts on any invalid proof. Only then is the
// aggregation recorded. The aggregation-program vkey is already registered
// (registerAggProgram tx 0x223960cb...), and all folded inner programs
// (zkscreen, over18, zkml-mnist) are already registered, so the recorded entry
// should show recognized == count.
//
// Uses an INLINE ABI: no local artifact of AereProofAggregator is required.
//
// EIP-7825 (Fusaka) per-tx gas cap = 2^24 = 16,777,216. A gateway Groth16
// verify is well under this; we estimateGas and assert before sending.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=<deployer key from .env> \
//   PROOF_JSON=/root/agg-scale-proof.json \
//     npx hardhat run scripts/record-aggregation-scale.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const AGGREGATOR = "0x6a260238890E740dB12b371E0C5d17a2470F84C5";
const GATEWAY = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";
const EIP7825_CAP = 16777216n; // 2^24

const ABI = [
  "function isAggProgram(bytes32) view returns (bool)",
  "function innerPrograms(bytes32) view returns (bool known, bytes32 onChainVKey, string label)",
  "function aggregationCount() view returns (uint256)",
  "function SP1_VERIFIER() view returns (address)",
  "function verifyAggregation(bytes32 aggVKey, bytes32[] innerVKeyDigests, bytes32[] innerPvHashes, bytes publicValues, bytes proof) view returns (bytes32 composite)",
  "function recordAggregation(bytes32 aggVKey, bytes32[] innerVKeyDigests, bytes32[] innerPvHashes, bytes publicValues, bytes proof) returns (bytes32 composite)",
  "function getAggregation(bytes32 composite) view returns (bool exists, bytes32 aggVKey, uint32 count, uint32 recognized, uint64 at, address submitter)",
];

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}

async function main() {
  const [signer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("signer  :", signer.address);
  if (net.chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const proofPath = process.env.PROOF_JSON;
  if (!proofPath) throw new Error("set PROOF_JSON to the agg-scale-proof.json path");
  const agg = JSON.parse(fs.readFileSync(proofPath, "utf8"));

  const aggVKey = agg.aggProgramVKey;
  const inner = agg.inner;
  const innerDigests = inner.map((x) => x.koalabearVKeyDigest);
  const innerPvHashes = inner.map((x) => x.publicValuesSha256);
  console.log("aggregator      :", AGGREGATOR);
  console.log("aggProgramVKey  :", aggVKey);
  console.log("innerCount      :", agg.innerCount, "(child proofs folded into ONE Groth16 proof)");
  console.log("compositeDigest :", agg.compositeDigest);
  console.log("proof           :", (agg.proof.length - 2) / 2, "bytes, selector", agg.proofSelector);
  for (const x of inner) {
    console.log(
      `  - #${String(x.instance).padEnd(2)} ${x.program.padEnd(12)} pvSha ${x.publicValuesSha256} user ${x.user}`
    );
  }
  if (inner.length !== agg.innerCount) throw new Error("inner[] length != innerCount");

  const c = new ethers.Contract(AGGREGATOR, ABI, signer);

  // ── preflight: contract wiring and registrations ──
  const gw = await c.SP1_VERIFIER();
  if (gw.toLowerCase() !== GATEWAY.toLowerCase()) throw new Error(`SP1_VERIFIER ${gw} != gateway ${GATEWAY}`);
  const reg = await c.isAggProgram(aggVKey);
  console.log("\nisAggProgram    :", reg);
  if (!reg) throw new Error("aggregation program vkey not registered on-chain");
  const seen = new Set();
  for (const d of innerDigests) {
    if (seen.has(d)) continue;
    seen.add(d);
    const p = await c.innerPrograms(d);
    console.log(`innerProgram ${d} -> known=${p.known} label=${p.label}`);
  }
  const before = await c.aggregationCount();
  console.log("aggregationCount (before):", before.toString());

  // ── stateless verify first (view, through the live gateway) ──
  const composite = await c.verifyAggregation(aggVKey, innerDigests, innerPvHashes, agg.publicValues, agg.proof);
  console.log("\nverifyAggregation() view composite:", composite);
  if (composite.toLowerCase() !== agg.compositeDigest.toLowerCase()) {
    throw new Error(`composite mismatch: view ${composite} != json ${agg.compositeDigest}`);
  }

  // ── estimateGas + EIP-7825 cap check ──
  const gas = await c.recordAggregation.estimateGas(aggVKey, innerDigests, innerPvHashes, agg.publicValues, agg.proof);
  console.log("estimateGas recordAggregation:", gas.toString(),
    "| EIP-7825 cap", EIP7825_CAP.toString(), "| under cap:", gas < EIP7825_CAP);
  if (gas >= EIP7825_CAP) throw new Error("estimateGas exceeds EIP-7825 per-tx cap");

  // ── record (THE on-chain verification tx) ──
  const tx = await c.recordAggregation(aggVKey, innerDigests, innerPvHashes, agg.publicValues, agg.proof,
    { gasLimit: gas + gas / 5n });
  console.log("\nrecordAggregation tx sent:", tx.hash);
  const rc = await tx.wait();
  console.log("status:", rc.status, "| block", rc.blockNumber, "| gasUsed", rc.gasUsed.toString());
  if (rc.status !== 1) throw new Error("recordAggregation status != 1");

  // ── read back the recorded entry ──
  const r = await c.getAggregation(agg.compositeDigest);
  console.log("\ngetAggregation readback:");
  console.log("  exists    :", r.exists);
  console.log("  aggVKey   :", r.aggVKey);
  console.log("  count     :", r.count.toString());
  console.log("  recognized:", r.recognized.toString());
  // r[4], not r.at: ethers v6 Result proxies Array.prototype.at, shadowing the named field
  console.log("  at        :", r[4].toString());
  console.log("  submitter :", r.submitter);
  if (!r.exists) throw new Error("aggregation record missing");
  if (Number(r.count) !== agg.innerCount) throw new Error("recorded count != innerCount");
  const after = await c.aggregationCount();
  console.log("aggregationCount (after):", after.toString());

  // ── tamper tests (eth_call, must revert) ──
  // 1) tamper the proof body (keep the 4-byte selector so it still routes to the gateway)
  const tp = agg.proof.slice(0, 10) + (agg.proof[10] === "0" ? "1" : "0") + agg.proof.slice(11);
  let rejProof = "NOT REJECTED";
  try { await c.verifyAggregation(aggVKey, innerDigests, innerPvHashes, agg.publicValues, tp); }
  catch (e) { rejProof = revertOf(e); }
  console.log("\ntampered PROOF verifyAggregation() ->", rejProof);

  // 2) drop one child: composite recomputation must mismatch the committed pv
  let rejDrop = "NOT REJECTED";
  try {
    await c.verifyAggregation(aggVKey, innerDigests.slice(1), innerPvHashes.slice(1), agg.publicValues, agg.proof);
  } catch (e) { rejDrop = revertOf(e); }
  console.log("dropped-child verifyAggregation() ->", rejDrop);
  if (rejProof === "NOT REJECTED" || rejDrop === "NOT REJECTED") throw new Error("tamper test failed to revert");

  // ── persist submission record ──
  const OUT = path.join(__dirname, "..", "deployments", "proof-aggregator-scale.json");
  const out = {
    chainId: 2800,
    contract: "AereProofAggregator",
    address: AGGREGATOR,
    sp1Verifier: GATEWAY,
    sp1VerifierVersion: "v6.x (groth16 selector 0x4388a21c)",
    note: agg.note,
    aggregation: {
      aggProgramVKey: aggVKey,
      innerCount: agg.innerCount,
      compositeDigest: agg.compositeDigest,
      compositeFormula: agg.compositeFormula,
      publicValues: agg.publicValues,
      proofSelector: agg.proofSelector,
      baseUser: agg.baseUser,
      baseAttestedAt: agg.baseAttestedAt,
      userDerivation: agg.userDerivation,
      timings: agg.timings,
      inner: inner.map((x) => ({
        instance: x.instance,
        program: x.program,
        onChainVKey: x.onChainVKey,
        koalabearVKeyDigest: x.koalabearVKeyDigest,
        publicValuesSha256: x.publicValuesSha256,
        publicValuesLen: x.publicValuesLen,
        user: x.user,
        attestedAt: x.attestedAt,
        params: x.params,
        proveSeconds: x.proveSeconds,
      })),
    },
    recordTx: rc.hash,
    recordBlock: rc.blockNumber,
    recordGasUsed: rc.gasUsed.toString(),
    recordStatus: rc.status,
    recorded: {
      exists: r.exists,
      count: r.count.toString(),
      recognized: r.recognized.toString(),
      at: r[4].toString(),
      submitter: r.submitter,
    },
    aggregationCountAfter: after.toString(),
    tamperRejection: { tamperedProof: rejProof, droppedChild: rejDrop },
    signer: signer.address,
    submittedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
