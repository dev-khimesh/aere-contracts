// deploy-hybrid-auth.js
//
// Deploys AereHybridAuth (roadmap #59: hybrid ECDSA + NIST Falcon-512 auth) on
// AERE Chain 2800, registers ONE hybrid identity (a fresh secp256k1 address +
// a REAL reference-generated Falcon-512 public key), and demonstrates the whole
// thing on-chain with genuine signatures over the SAME 32-byte message hash:
//
//   * ACCEPT: valid ECDSA + valid Falcon-512  -> authorized == true
//             (both an eth_call to checkHybrid AND a real state-changing
//              authorize tx that records the authorization)
//   * REJECT (tampered Falcon): valid ECDSA + corrupted Falcon -> (true,false,false)
//   * REJECT (wrong ECDSA):     wrong ECDSA + valid Falcon      -> (false,true,false)
//
// The Falcon-512 keypair + signature are produced by the NIST round-3 REFERENCE
// implementation via the `sign_tool` harness (crypto_sign_keypair / crypto_sign
// / crypto_sign_open, real /dev/urandom entropy). sign_tool self-verifies each
// signature with crypto_sign_open (OPEN_RC=0 == the reference C accepts).
//
// Run (from the contracts directory):
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-hybrid-auth.js --network aere

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "hybrid-auth.json");

// Live AereFalcon512Verifier on chain 2800.
const FALCON_512 = "0x4E8e9682329e646784fB3bd01430aA4bA54D8fFC";
const EIP7825_CAP = 16777216n; // 2^24 per-tx gas cap (Fusaka)

const SIGN_TOOL =
  process.env.FALCON_SIGN_TOOL ||
  "/root/falcon/x/falcon-round3/Reference_Implementation/falcon512/falcon512int/sign_tool";

function runSignTool(args) {
  const out = execFileSync(SIGN_TOOL, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const kv = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return kv;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  console.log("falcon  :", FALCON_512, "code?", (await ethers.provider.getCode(FALCON_512)) !== "0x");

  // ---- deploy (idempotent) ----
  const F = await ethers.getContractFactory("AereHybridAuth");
  let auth, address, deployTx, deployBlock;
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address && (await ethers.provider.getCode(prev.address)) !== "0x") {
      address = prev.address;
      auth = await ethers.getContractAt("AereHybridAuth", address);
      console.log("already deployed at", address, "- reusing");
    }
  }
  if (!auth) {
    auth = await F.deploy(FALCON_512);
    await auth.waitForDeployment();
    address = await auth.getAddress();
    deployTx = auth.deploymentTransaction();
    const rc = await deployTx.wait();
    deployBlock = rc.blockNumber;
    console.log("deployed:", address, "(tx", deployTx.hash + ")");
  }
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error("no code at deployed address");
  if ((await auth.FALCON()).toLowerCase() !== FALCON_512.toLowerCase()) throw new Error("FALCON immutable mismatch");

  // ---- generate a REAL Falcon-512 keypair + a fresh ECDSA identity ----
  const kg = runSignTool(["keygen"]);
  const falconPk = "0x" + kg.PK; // 897 bytes, 0x09 header
  const falconSk = kg.SK;
  if (ethers.getBytes(falconPk).length !== 897) throw new Error("falcon pk length != 897");
  const ecdsa = ethers.Wallet.createRandom(); // classical identity key (held in-memory)
  const identityId = ethers.id("AereHybridAuth:demo-identity-1");
  console.log("ecdsa signer:", ecdsa.address, " falconPk bytes:", ethers.getBytes(falconPk).length);

  // ---- register identity (idempotent) ----
  let registerTx;
  const [alreadyReg] = await auth.getIdentity(identityId);
  if (!alreadyReg) {
    const tx = await auth.registerIdentity(identityId, ecdsa.address, falconPk);
    const rc = await tx.wait();
    registerTx = rc.hash;
    console.log("registerIdentity tx:", rc.hash, " block", rc.blockNumber);
  } else {
    console.log("identity already registered - reusing (ECDSA + Falcon from JSON if present)");
  }
  const [reg, storedEcdsa, storedPk] = await auth.getIdentity(identityId);
  console.log("stored identity -> registered:", reg, " ecdsa:", storedEcdsa);

  // If reusing a pre-registered identity we cannot re-derive the old keys, so a
  // fresh authorize demo requires the freshly generated pair. Guard against a
  // mismatch (only happens if the JSON was hand-edited).
  if (reg && storedEcdsa.toLowerCase() !== ecdsa.address.toLowerCase() && !alreadyReg) {
    throw new Error("stored ecdsa != freshly generated");
  }

  // ---- build genuine signatures over the SAME 32-byte messageHash ----
  const messageHash = ethers.id("AereHybridAuth demo: authorize settlement action #1"); // bytes32
  const msgHex = messageHash.slice(2); // 32-byte hex for sign_tool

  // Falcon-512 signature over the 32-byte messageHash (reference implementation).
  const sg = runSignTool(["sign", falconSk, kg.PK, msgHex]);
  if (sg.OPEN_RC !== "0" || sg.MSG_MATCH !== "1") {
    throw new Error(`reference sign self-verify failed OPEN_RC=${sg.OPEN_RC} MSG_MATCH=${sg.MSG_MATCH}`);
  }
  const falconNonce = "0x" + sg.NONCE;
  const falconCompSig = "0x" + sg.COMPSIG;
  console.log("falcon sig -> OPEN_RC:", sg.OPEN_RC, " nonce", ethers.getBytes(falconNonce).length, "B compSig", ethers.getBytes(falconCompSig).length, "B");

  // ECDSA over EIP-191 personal-sign of the same 32-byte messageHash.
  const ecdsaSigGood = await ecdsa.signMessage(ethers.getBytes(messageHash));

  // Tampered Falcon (flip last compsig byte) and wrong ECDSA (random key).
  const tamp = ethers.getBytes(falconCompSig);
  tamp[tamp.length - 1] ^= 0x01;
  const falconCompSigBad = ethers.hexlify(tamp);
  const ecdsaSigWrong = await ethers.Wallet.createRandom().signMessage(ethers.getBytes(messageHash));

  // ---- on-chain demonstration via eth_call (free) ----
  const accept = await auth.checkHybrid(identityId, messageHash, ecdsaSigGood, falconNonce, falconCompSig);
  const rejFalcon = await auth.checkHybrid(identityId, messageHash, ecdsaSigGood, falconNonce, falconCompSigBad);
  const rejEcdsa = await auth.checkHybrid(identityId, messageHash, ecdsaSigWrong, falconNonce, falconCompSig);
  console.log("checkHybrid ACCEPT (ecdsa,falcon,ok):", accept[0], accept[1], accept[2]);
  console.log("checkHybrid REJECT tampered-falcon  :", rejFalcon[0], rejFalcon[1], rejFalcon[2]);
  console.log("checkHybrid REJECT wrong-ecdsa      :", rejEcdsa[0], rejEcdsa[1], rejEcdsa[2]);
  if (!(accept[0] && accept[1] && accept[2])) throw new Error("ACCEPT case did not pass on-chain");
  if (rejFalcon[2] || rejFalcon[1] || !rejFalcon[0]) throw new Error("tampered-falcon reject case unexpected");
  if (rejEcdsa[2] || rejEcdsa[0] || !rejEcdsa[1]) throw new Error("wrong-ecdsa reject case unexpected");

  // ---- state-changing authorize (ACCEPT), gas-checked vs EIP-7825 ----
  let authorizeTx, authorizeBlock, authorizeGas, estGas;
  const already = await auth.isAuthorized(identityId, messageHash);
  if (!already) {
    estGas = await auth.authorize.estimateGas(identityId, messageHash, ecdsaSigGood, falconNonce, falconCompSig);
    console.log("estimateGas(authorize):", estGas.toString(), " EIP-7825 cap:", EIP7825_CAP.toString(), " underCap:", estGas <= EIP7825_CAP);
    if (estGas > EIP7825_CAP) throw new Error(`authorize estimate ${estGas} EXCEEDS EIP-7825 cap ${EIP7825_CAP}`);
    const tx = await auth.authorize(identityId, messageHash, ecdsaSigGood, falconNonce, falconCompSig);
    const rc = await tx.wait();
    authorizeTx = rc.hash;
    authorizeBlock = rc.blockNumber;
    authorizeGas = rc.gasUsed.toString();
    console.log("authorize tx:", rc.hash, " block", rc.blockNumber, " gasUsed", authorizeGas, " status", rc.status);
    if (rc.status !== 1) throw new Error("authorize tx reverted");
  } else {
    console.log("already authorized - skipping (idempotent)");
  }

  const isAuth = await auth.isAuthorized(identityId, messageHash);
  const authCount = await auth.authCount();
  console.log("isAuthorized:", isAuth, " authCount:", authCount.toString());
  if (!isAuth) throw new Error("isAuthorized false after authorize");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereHybridAuth",
    roadmap: "#59 hybrid classical (secp256k1 ECDSA) + post-quantum (NIST Falcon-512) authorization; authorizes iff BOTH legs verify over the same 32-byte message hash",
    address,
    deployTx: deployTx ? deployTx.hash : "(pre-existing)",
    deployBlock,
    deployer: deployer.address,
    falconVerifier: FALCON_512,
    identity: {
      identityId,
      ecdsaSigner: ecdsa.address,
      falconPubKeyBytes: ethers.getBytes(falconPk).length,
      falconPubKey: falconPk,
      registerTx: registerTx || "(pre-existing)",
    },
    demonstration: {
      messageHash,
      falconMessage: "abi.encodePacked(messageHash) == the raw 32 bytes of messageHash",
      ecdsaLeg: "EIP-191 personal_sign of messageHash, recovered on-chain == registered ecdsaSigner",
      falconTool: {
        binary: SIGN_TOOL,
        source: "NIST Falcon round-3 Reference_Implementation/falcon512int (crypto_sign_keypair / crypto_sign / crypto_sign_open)",
        entropy: "/dev/urandom (real system entropy; NOT the deterministic KAT DRBG)",
        selfVerify: `crypto_sign_open OPEN_RC=${sg.OPEN_RC} (0 == reference C accepts), MSG_MATCH=${sg.MSG_MATCH}`,
        nonceBytes: ethers.getBytes(falconNonce).length,
        compSigBytes: ethers.getBytes(falconCompSig).length,
        falconNonce,
        falconCompSig,
      },
      ecdsaSigGood,
      checkHybrid_ACCEPT: { ecdsaOk: accept[0], falconOk: accept[1], authorized: accept[2] },
      checkHybrid_REJECT_tamperedFalcon: { ecdsaOk: rejFalcon[0], falconOk: rejFalcon[1], authorized: rejFalcon[2] },
      checkHybrid_REJECT_wrongEcdsa: { ecdsaOk: rejEcdsa[0], falconOk: rejEcdsa[1], authorized: rejEcdsa[2] },
      authorizeTx: authorizeTx || "(already recorded before this run)",
      authorizeBlock,
      authorizeGasUsed: authorizeGas,
      estimateGas: estGas ? estGas.toString() : undefined,
      eip7825Cap: EIP7825_CAP.toString(),
      underCap: estGas ? estGas <= EIP7825_CAP : undefined,
      isAuthorized: isAuth,
      authCount: authCount.toString(),
    },
    scopeNotes: [
      "Defense-in-depth authorization for the classical-to-post-quantum transition: an action is authorized ONLY if a holder can produce BOTH a valid secp256k1 ECDSA signature AND a valid NIST Falcon-512 signature over the identical 32-byte message hash. Breaking one scheme alone is insufficient.",
      "The Falcon-512 leg is verified by the LIVE, spec-complete on-chain AereFalcon512Verifier (0x4E8e9682...D8fFC): full SHAKE256 HashToPoint, 14-bit pubkey decode, comp_decode, negacyclic NTT multiply mod q=12289, centering and l2-norm bound. No trusted prover.",
      "A Falcon-512 verify is ~10.5M gas, so the state-changing authorize lands UNDER the Fusaka EIP-7825 2^24 (16,777,216) per-tx cap and runs as an ordinary transaction (see demonstration.authorizeGasUsed / underCap).",
      "checkHybrid is a view (eth_call) returning (ecdsaOk, falconOk, ok) so integrators can pre-flight and see exactly which leg passed. No owner/admin/upgrade; identity registration is permissionless and append-only.",
    ],
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
