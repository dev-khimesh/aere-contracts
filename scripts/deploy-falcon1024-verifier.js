// deploy-falcon1024-verifier.js
//
// Deploys AereFalcon1024Verifier (roadmap #29) on AERE Chain 2800 and performs
// live, read-only (eth_call) verification of the OFFICIAL NIST Falcon-1024
// Known-Answer-Test vectors on-chain: valid vectors return true, a tampered
// signature returns false, and a valid signature under the wrong public key
// returns false.
//
// KAT source: falcon1024-KAT.rsp from the Falcon round-3 NIST submission,
// SHA-256 036a0bf5260573cec44977284dfef756cd1143db9961b981bd1fb55828acb20d.
// test/falcon1024_kat0.json carries vectors 0 and 1.
//
// NOTE on verifyAndRecord: AERE L1 enforces the EIP-7825 per-transaction gas
// cap (2^24 = 16,777,216). A full Falcon-1024 verify costs ~21.7M gas, so the
// state-changing verifyAndRecord CANNOT be included as an L1 transaction. The
// verify()/verifySignedMessage() functions are `pure` and are the canonical
// verification interface; they run fine via eth_call (not subject to the tx
// cap). This script therefore validates via eth_call, which is exactly the
// task's on-chain acceptance gate.
//
// Run:
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-falcon1024-verifier.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const kat = require("../test/falcon1024_kat0.json");

const OUT = path.join(__dirname, "..", "deployments", "falcon-1024-verifier.json");

// eth_call helper that first tries with no explicit gas (node uses the huge
// block gas limit), then falls back to an explicit high gas if needed.
async function callBool(fn, args) {
  try {
    return await fn.staticCall(...args);
  } catch (e) {
    return await fn.staticCall(...args, { gasLimit: 30_000_000 });
  }
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  let address, deployTx, rc;
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address) {
      const code = await ethers.provider.getCode(prev.address);
      if (code && code !== "0x") {
        console.log("already deployed at", prev.address, "- re-verifying via eth_call");
        address = prev.address;
      }
    }
  }

  const F = await ethers.getContractFactory("AereFalcon1024Verifier");
  let v;
  if (address) {
    v = await ethers.getContractAt("AereFalcon1024Verifier", address);
  } else {
    v = await F.deploy();
    await v.waitForDeployment();
    address = await v.getAddress();
    deployTx = v.deploymentTransaction();
    rc = await deployTx.wait();
    console.log("deployed:", address, "(tx", deployTx.hash + ")");
  }

  const code = await ethers.provider.getCode(address);
  if (!code || code === "0x") throw new Error("no code at deployed address");

  // ---- live eth_call KAT checks ----
  const valid0 = await callBool(v.verify, [kat.pk, kat.msg, kat.nonce, kat.compsig]);
  console.log("verify(KAT#0 valid)                 ->", valid0);
  const validSm0 = await callBool(v.verifySignedMessage, [kat.pk, kat.sm]);
  console.log("verifySignedMessage(KAT#0 valid)    ->", validSm0);

  const tb = ethers.getBytes(kat.sm);
  tb[tb.length - 5] ^= 0x02; // corrupt a byte inside the signature region
  const tampered = await callBool(v.verifySignedMessage, [kat.pk, ethers.hexlify(tb)]);
  console.log("verifySignedMessage(KAT#0 tampered) ->", tampered);

  const valid1 = await callBool(v.verifySignedMessage, [kat.pk1, kat.sm1]);
  console.log("verifySignedMessage(KAT#1 valid)    ->", valid1);

  const wrongKey = await callBool(v.verifySignedMessage, [kat.pk, kat.sm1]);
  console.log("verifySignedMessage(KAT#1 wrong pk) ->", wrongKey);

  if (!valid0 || !validSm0 || tampered || !valid1 || wrongKey) {
    throw new Error("live KAT check failed; aborting before recording result");
  }

  const out = {
    chainId: Number(net.chainId),
    contract: "AereFalcon1024Verifier",
    roadmap: "#29 NIST Falcon-1024 on-chain lattice signature verifier",
    address,
    scheme:
      "NIST Falcon-1024 (round-3) lattice signature verifier, fully on-chain: " +
      "SHAKE256 HashToPoint, 14-bit / 1793-byte public-key decode, compressed-" +
      "signature (comp_decode) decode, negacyclic NTT multiply mod q=12289 in " +
      "Z_q[x]/(x^1024+1), centering, and l2-norm bound check (||(s1,s2)||^2 <= 70265242).",
    kat: {
      source: "falcon1024-KAT.rsp (Falcon round-3 NIST submission)",
      rspSha256: "036a0bf5260573cec44977284dfef756cd1143db9961b981bd1fb55828acb20d",
      vector0: {
        mlen: (kat.msg.length - 2) / 2,
        pkBytes: (kat.pk.length - 2) / 2,
        compSigBytes: (kat.compsig.length - 2) / 2,
        normSq: kat.norm,
        bound: kat.bound,
      },
      vector1: { normSq: kat.norm1 },
      independentOracle:
        "oracle arrays (c,h,s2,s1) and norms produced by an independent verifier " +
        "(OpenSSL SHAKE256 + schoolbook negacyclic convolution), matched bit-for-bit " +
        "by the contract's assembly-keccak + NTT path in the hardhat KAT test.",
    },
    liveVerify: {
      "verify(vec0 valid)": valid0,
      "verifySignedMessage(vec0 valid)": validSm0,
      "verifySignedMessage(vec0 tampered) rejected": !tampered,
      "verifySignedMessage(vec1 valid)": valid1,
      "verifySignedMessage(vec1 wrong pk) rejected": !wrongKey,
      method: "eth_call (read-only)",
    },
    verifyAndRecordNote:
      "verifyAndRecord (state-changing) needs ~21.7M gas and exceeds the AERE L1 " +
      "EIP-7825 per-tx gas cap (2^24 = 16,777,216), so it cannot be mined as an L1 " +
      "transaction. The pure verify()/verifySignedMessage() views are the canonical " +
      "verification interface and run via eth_call (not subject to the tx cap).",
    deployTx: deployTx ? deployTx.hash : "(pre-existing)",
    block: rc ? rc.blockNumber : undefined,
    codeBytes: (code.length - 2) / 2,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    relatedTo: {
      contract: "AereFalcon512Verifier",
      address: "0x4E8e9682329e646784fB3bd01430aA4bA54D8fFC",
      note: "degree-512 sibling; this is the degree-1024 (higher security) verifier.",
    },
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
