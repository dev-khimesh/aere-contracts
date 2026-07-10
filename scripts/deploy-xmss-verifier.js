// deploy-xmss-verifier.js
//
// Deploys AereXmssVerifier (roadmap #60: on-chain RFC 8391 XMSS-SHA2_10_256 many-time
// hash-based signature verification) on AERE Chain 2800 and demonstrates it on-chain
// against the OFFICIAL deterministic reference known-answer vector:
//
//   * ACCEPT: verify(official KAT root/seed/idx/R/message/wotsSig/auth) -> true   (eth_call)
//   * REJECT (tampered WOTS+): flip one byte of the OTS signature            -> false (eth_call)
//   * REJECT (tampered auth path): flip one byte of the Merkle auth path     -> false (eth_call)
//   * ACCEPT recorded on-chain: a state-changing verifyAndRecord tx (gas-checked vs EIP-7825)
//
// The KAT is the unmodified xmss-reference (github.com/XMSS/xmss-reference @171ccbd) program
// test/vectors.c, vectors_xmss(oid=1, mt=0): deterministic seed[i]=i, idx=2^(h-1)=512, msg=0x25.
// The raw bytes fed here reproduce that program's published shake128(.,10) hashes exactly
// (kat_pk_hash 7de72d19..., kat_sm_hash 8b6cb278...), and the reference xmss_core_sign_open
// accepts them (OPEN_RC=0). Independently cross-checked by a from-scratch Python and JS
// implementation of the RFC 8391 verify path (see test/xmssVerifier.test.js).
//
// Run (from the contracts directory):
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-xmss-verifier.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "xmss-verifier.json");
const KAT = require(path.join(__dirname, "..", "test", "fixtures", "xmss-sha2_10_256-kat.json"));
const EIP7825_CAP = 16777216n; // 2^24 per-tx gas cap (Fusaka)

function tamper(hex) {
  const b = ethers.getBytes(hex);
  b[0] ^= 0x01;
  return ethers.hexlify(b);
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  // ---- deploy (idempotent) ----
  const F = await ethers.getContractFactory("AereXmssVerifier");
  let v, address, deployTx, deployBlock;
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address && (await ethers.provider.getCode(prev.address)) !== "0x") {
      address = prev.address;
      v = await ethers.getContractAt("AereXmssVerifier", address);
      console.log("already deployed at", address, "- reusing");
    }
  }
  if (!v) {
    v = await F.deploy();
    await v.waitForDeployment();
    address = await v.getAddress();
    deployTx = v.deploymentTransaction();
    const rc = await deployTx.wait();
    deployBlock = rc.blockNumber;
    console.log("deployed:", address, "(tx", deployTx.hash + ")");
  }
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error("no code at deployed address");

  // ---- the official reference vector ----
  const args = [KAT.pubRoot, KAT.pubSeed, KAT.idx, KAT.R, KAT.msg, KAT.wots, KAT.auth];
  const wotsBad = KAT.wots.slice();
  wotsBad[0] = tamper(wotsBad[0]);
  const authBad = KAT.auth.slice();
  authBad[9] = tamper(authBad[9]);

  // ---- on-chain demonstration via eth_call (free) ----
  const accept = await v.verify(...args);
  const rejWots = await v.verify(KAT.pubRoot, KAT.pubSeed, KAT.idx, KAT.R, KAT.msg, wotsBad, KAT.auth);
  const rejAuth = await v.verify(KAT.pubRoot, KAT.pubSeed, KAT.idx, KAT.R, KAT.msg, KAT.wots, authBad);
  console.log("verify ACCEPT (official KAT)      :", accept);
  console.log("verify REJECT (tampered WOTS+)    :", rejWots);
  console.log("verify REJECT (tampered auth path):", rejAuth);
  if (accept !== true) throw new Error("ACCEPT case did not pass on-chain");
  if (rejWots !== false) throw new Error("tampered-WOTS reject case unexpected");
  if (rejAuth !== false) throw new Error("tampered-auth reject case unexpected");

  // ---- state-changing verifyAndRecord (ACCEPT), gas-checked vs EIP-7825 ----
  const estGas = await v.verifyAndRecord.estimateGas(...args);
  console.log("estimateGas(verifyAndRecord):", estGas.toString(), " EIP-7825 cap:", EIP7825_CAP.toString(), " underCap:", estGas <= EIP7825_CAP);
  if (estGas > EIP7825_CAP) throw new Error(`verifyAndRecord estimate ${estGas} EXCEEDS EIP-7825 cap ${EIP7825_CAP}`);

  let recordTx, recordBlock, recordGas;
  const tx = await v.verifyAndRecord(...args);
  const rc = await tx.wait();
  recordTx = rc.hash;
  recordBlock = rc.blockNumber;
  recordGas = rc.gasUsed.toString();
  console.log("verifyAndRecord tx:", rc.hash, " block", rc.blockNumber, " gasUsed", recordGas, " status", rc.status);
  if (rc.status !== 1) throw new Error("verifyAndRecord tx reverted");

  const lastResult = await v.lastResult();
  const verifyCount = await v.verifyCount();
  console.log("lastResult:", lastResult, " verifyCount:", verifyCount.toString());
  if (lastResult !== true) throw new Error("lastResult false after ACCEPT record");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereXmssVerifier",
    roadmap: "#60 on-chain RFC 8391 XMSS-SHA2_10_256 many-time hash-based signature verification (WOTS+ leaf + h=10 Merkle authentication path to the long-term public root), the honest many-time extension of the live WOTS+ one-time AerePQCVerifier",
    scheme: "XMSS-SHA2_10_256 (RFC 8391 OID 0x00000001): n=32, w=16, h=10, SHA-256, padding_len=32",
    address,
    deployTx: deployTx ? deployTx.hash : "(pre-existing)",
    deployBlock,
    deployer: deployer.address,
    katSource: {
      repo: "github.com/XMSS/xmss-reference",
      commit: "171ccbd26f098542a67eb5d2b128281c80bd71a6",
      program: "test/vectors.c vectors_xmss(oid=1, mt=0) — deterministic: seed[i]=i for i in 0..3n-1, idx set to 2^(h-1)=512, message = single byte 0x25 (37)",
      referenceKnownAnswer: {
        note: "the unmodified reference test/vectors program prints shake128(.,10) hashes; the raw bytes used here reproduce them exactly",
        kat_pk_hash_shake128_10: KAT.kat_pk_hash_shake128_10,
        kat_sm_hash_shake128_10: KAT.kat_sm_hash_shake128_10,
      },
      referenceSelfVerify: "xmss_core_sign_open(sm, pk) returns 0 (reference C accepts) and recovers message byte 37",
      independentCrossCheck: "from-scratch Python and JS (ethers) reimplementations of the RFC 8391 verify path recompute the identical root (see test/xmssVerifier.test.js)",
    },
    vector: {
      pubRoot: KAT.pubRoot,
      pubSeed: KAT.pubSeed,
      idx: KAT.idx,
      R: KAT.R,
      message: KAT.msg,
      wotsSigLen: KAT.wots.length,
      authPathLen: KAT.auth.length,
    },
    demonstration: {
      verify_ACCEPT_officialKAT: accept,
      verify_REJECT_tamperedWots: rejWots,
      verify_REJECT_tamperedAuth: rejAuth,
      verifyAndRecordTx: recordTx,
      verifyAndRecordBlock: recordBlock,
      verifyAndRecordGasUsed: recordGas,
      estimateGas: estGas.toString(),
      eip7825Cap: EIP7825_CAP.toString(),
      underCap: estGas <= EIP7825_CAP,
      lastResult,
      verifyCount: verifyCount.toString(),
    },
    scopeNotes: [
      "Real hash-based post-quantum verification executed on chain: WOTS+ one-time leaf verification (67 keccak-free SHA-256 hash chains with per-address PRF keys and bitmasks) + L-tree compression + a height-10 Merkle authentication path to the long-term XMSS public root, all per RFC 8391 with the SHA-256 toolbox (F/H/H_msg/PRF, padding_len=n=32). Security rests on SHA-256 pre-image/collision resistance, not on the ECDLP that Shor's algorithm breaks.",
      "verify() is a pure view; verification is demonstrated for free via eth_call (accept the official KAT, reject a tampered OTS signature or a tampered authentication path). verifyAndRecord() additionally records the result on-chain and lands under the Fusaka EIP-7825 2^24 (16,777,216) per-tx gas cap (see demonstration.verifyAndRecordGasUsed / underCap).",
      "HONEST SCOPE: XMSS is a STATEFUL many-time scheme. This contract verifies a signature against a given (root, SEED); it does NOT enforce the signer's one-time-per-leaf state. Signing security requires the off-chain signer to never reuse a leaf index (idx). Reusing an index breaks WOTS+, not this verifier. No owner/admin/upgrade.",
      "Validated against the OFFICIAL reference deterministic vector only (no self-made vectors): the fed bytes reproduce the reference test/vectors shake128 known answers and the reference xmss_core_sign_open accepts them; independently cross-checked by from-scratch Python and JS oracles.",
    ],
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
