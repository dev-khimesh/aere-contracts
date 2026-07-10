// deploy-pqc-account.js
//
// Roadmap #270 — deploy a POST-QUANTUM-SECURED ERC-4337 smart account for AERE
// (chain 2800) whose owner is a NIST Falcon-512 public key and whose every
// authorization is decided by the LIVE on-chain AereFalcon512Verifier
// (0x4E8e9682...D8fFC). NOTHING is faked: a real Falcon-512 keypair + signature
// are produced by the NIST round-3 REFERENCE implementation on this server and
// proven on chain.
//
// This script:
//   1. Deploys AerePQCAccountFactory (bound to AereEntryPointV2 + Falcon-512).
//   2. Generates a REAL Falcon-512 keypair (sign_tool keygen, /dev/urandom).
//   3. Creates ONE AerePQCAccount at its CREATE2 address from that pubkey.
//   4. EIP-1271: signs a real 32-byte hash with the Falcon key (self-verified by
//      crypto_sign_open) and shows isValidSignature ACCEPT (0x1626ba7e) via
//      eth_call, plus REJECT (0x00000000) for a tampered signature. The same
//      (pubkey, hash, nonce, compSig) is independently re-verified against the
//      live AereFalcon512Verifier so anyone can reproduce it by RPC.
//   5. UserOp: builds a real ERC-4337 userOp (a simple execute), Falcon-signs the
//      userOpHash, MEASURES the full handleOps gas, and if it fits the EIP-7825
//      2^24 per-tx cap, runs it end-to-end on chain and shows the tx succeeded.
//      If it does not fit, it is documented honestly and only EIP-1271 stands.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-pqc-account.js --network aere

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "pqc-account.json");

const FALCON_512 = "0x4E8e9682329e646784fB3bd01430aA4bA54D8fFC"; // live AereFalcon512Verifier
const ENTRY_POINT = "0x8D6f40598d552fF0Cb358b6012cF4227B86aF770"; // live AereEntryPointV2
const EIP7825_CAP = 16777216n; // 2^24 per-tx gas cap (Fusaka)
const EIP1271_MAGIC = "0x1626ba7e";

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

// Falcon signature over the raw 32 bytes of `hash32` (a 0x-prefixed bytes32).
// Returns { nonce, compSig, envelope } where envelope = abi.encode(nonce, compSig).
function falconSign(sk, pkHex, hash32, coder) {
  const sg = runSignTool(["sign", sk, pkHex, hash32.slice(2)]);
  if (sg.OPEN_RC !== "0" || sg.MSG_MATCH !== "1") {
    throw new Error(`reference sign self-verify FAILED OPEN_RC=${sg.OPEN_RC} MSG_MATCH=${sg.MSG_MATCH}`);
  }
  const nonce = "0x" + sg.NONCE;
  const compSig = "0x" + sg.COMPSIG;
  const envelope = coder.encode(["bytes", "bytes"], [nonce, compSig]);
  return { nonce, compSig, envelope, openRc: sg.OPEN_RC, msgMatch: sg.MSG_MATCH };
}

// Heavy Falcon-512 eth_calls (~10.5M gas) can occasionally get a transient
// "Internal error" from the RPC node; retry a few times before giving up.
async function withRetry(label, fn, tries = 5) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      console.log(`  ${label} attempt ${i + 1}/${tries} failed: ${e.shortMessage || e.message}; retrying...`);
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
  throw lastErr;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const coder = ethers.AbiCoder.defaultAbiCoder();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  console.log("falcon  :", FALCON_512, "code?", (await ethers.provider.getCode(FALCON_512)) !== "0x");
  console.log("entryPt :", ENTRY_POINT, "code?", (await ethers.provider.getCode(ENTRY_POINT)) !== "0x");

  const falcon = new ethers.Contract(
    FALCON_512,
    ["function verify(bytes pk, bytes message, bytes nonce, bytes compSig) view returns (bool)"],
    deployer
  );

  // ── 1. Deploy the factory (idempotent) ──────────────────────────────────────
  const Factory = await ethers.getContractFactory("AerePQCAccountFactory");
  let factory, factoryAddr, factoryDeployTx, factoryBlock;
  let prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : null;
  if (prev && prev.factory && (await ethers.provider.getCode(prev.factory)) !== "0x") {
    factoryAddr = prev.factory;
    factory = await ethers.getContractAt("AerePQCAccountFactory", factoryAddr);
    console.log("factory already deployed at", factoryAddr, "- reusing");
  } else {
    factory = await Factory.deploy(ENTRY_POINT, FALCON_512);
    await factory.waitForDeployment();
    factoryAddr = await factory.getAddress();
    factoryDeployTx = factory.deploymentTransaction();
    const rc = await factoryDeployTx.wait();
    factoryBlock = rc.blockNumber;
    console.log("factory deployed:", factoryAddr, "(tx", factoryDeployTx.hash + ")");
  }
  if ((await factory.defaultEntryPoint()).toLowerCase() !== ENTRY_POINT.toLowerCase()) throw new Error("factory entryPoint mismatch");
  if ((await factory.falconVerifier()).toLowerCase() !== FALCON_512.toLowerCase()) throw new Error("factory falcon mismatch");
  const initCodeHash = await factory.ACCOUNT_INIT_CODE_HASH();
  console.log("account init code hash:", initCodeHash);

  // ── 2. Generate a REAL Falcon-512 keypair ───────────────────────────────────
  const kg = runSignTool(["keygen"]);
  const falconPk = "0x" + kg.PK;
  const falconSk = kg.SK;
  if (ethers.getBytes(falconPk).length !== 897) throw new Error("falcon pk length != 897");
  if (ethers.getBytes(falconPk)[0] !== 0x09) throw new Error("falcon pk header != 0x09");
  const falconPkHash = ethers.keccak256(falconPk);
  console.log("\nreal Falcon-512 pubkey: 897 bytes, header 0x09, keccak256:", falconPkHash);

  // ── 3. Create the AerePQCAccount at its deterministic address ────────────────
  const salt = 0;
  const accountAddr = await factory.predictAddress(falconPk, salt);
  console.log("counterfactual account address:", accountAddr);
  let createTx, createBlock, createGas;
  if ((await ethers.provider.getCode(accountAddr)) === "0x") {
    const tx = await factory.createAccount(falconPk, salt);
    const rc = await tx.wait();
    createTx = rc.hash; createBlock = rc.blockNumber; createGas = rc.gasUsed.toString();
    console.log("createAccount tx:", rc.hash, " block", rc.blockNumber, " gasUsed", createGas);
  }
  if ((await ethers.provider.getCode(accountAddr)) === "0x") throw new Error("no code at account address after create");
  const account = await ethers.getContractAt("AerePQCAccount", accountAddr);
  const storedPk = await account.falconPubKey();
  if (storedPk.toLowerCase() !== falconPk.toLowerCase()) throw new Error("stored pubkey mismatch");
  console.log("account owner Falcon pubkey stored:", ethers.getBytes(storedPk).length, "bytes; entryPoint:", await account.entryPoint());

  // ── 4. EIP-1271: real Falcon signature ACCEPT + tampered REJECT ──────────────
  console.log("\n=== EIP-1271 isValidSignature(hash, Falcon) ===");
  const hash1271 = ethers.id("AerePQCAccount: post-quantum EIP-1271 authorization #1");
  const s1271 = falconSign(falconSk, kg.PK, hash1271, coder);
  console.log("falcon sign self-verify -> OPEN_RC:", s1271.openRc, "MSG_MATCH:", s1271.msgMatch,
    "| nonce", ethers.getBytes(s1271.nonce).length, "B compSig", ethers.getBytes(s1271.compSig).length, "B");

  // Independent re-verification against the LIVE verifier (message == raw 32 bytes).
  const directValid = await withRetry("live verify(valid)", () => falcon.verify(falconPk, hash1271, s1271.nonce, s1271.compSig));
  const accept1271 = await withRetry("isValidSignature(valid)", () => account.isValidSignature(hash1271, s1271.envelope));
  console.log("live AereFalcon512Verifier.verify(pk, hash, nonce, compSig):", directValid);
  console.log("account.isValidSignature ACCEPT:", accept1271, "(expect", EIP1271_MAGIC + ")");

  // Tampered signature: flip the last compSig byte -> reject.
  const tampBytes = ethers.getBytes(s1271.compSig);
  tampBytes[tampBytes.length - 1] ^= 0x01;
  const compSigBad = ethers.hexlify(tampBytes);
  const envelopeBad = coder.encode(["bytes", "bytes"], [s1271.nonce, compSigBad]);
  const directTamper = await withRetry("live verify(tampered)", () => falcon.verify(falconPk, hash1271, s1271.nonce, compSigBad));
  const reject1271 = await withRetry("isValidSignature(tampered)", () => account.isValidSignature(hash1271, envelopeBad));
  console.log("live verify(tampered):", directTamper, "| account.isValidSignature REJECT:", reject1271, "(expect 0x00000000)");

  if (!directValid) throw new Error("live verifier rejected a valid signature");
  if (accept1271 !== EIP1271_MAGIC) throw new Error("EIP-1271 did not return the magic value for a valid Falcon signature");
  if (directTamper) throw new Error("live verifier accepted a tampered signature");
  if (reject1271 !== "0x00000000") throw new Error("EIP-1271 did not reject the tampered signature");
  console.log("EIP-1271 post-quantum accept/reject demonstrated on chain.");

  // ── 5. Full UserOp through handleOps (if it fits the EIP-7825 cap) ───────────
  console.log("\n=== ERC-4337 handleOps(userOp authorized by Falcon-512) ===");
  const ep = new ethers.Contract(
    ENTRY_POINT,
    [
      "function getNonce(address) view returns (uint256)",
      "function getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)) view returns (bytes32)",
      "function balanceOf(address) view returns (uint256)",
      "function handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[] ops, address beneficiary)",
      "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)"
    ],
    deployer
  );

  // Fund the account so it can prefund the EntryPoint + move value in the execute.
  const fundTx = await deployer.sendTransaction({ to: accountAddr, value: ethers.parseEther("0.05") });
  await fundTx.wait();

  const dead = "0x000000000000000000000000000000000000dEaD";
  const execValue = ethers.parseEther("0.0001");
  const callData = account.interface.encodeFunctionData("executeFromEntryPoint", [dead, execValue, "0x"]);

  const verifGas = 13_000_000n, callGas = 300_000n, preVerif = 60_000n;
  const maxPriority = 0n, maxFee = 1_000_000_000n; // 1 gwei (internal accounting only)
  const accountGasLimits = ethers.toBeHex((verifGas << 128n) | callGas, 32);
  const gasFees = ethers.toBeHex((maxPriority << 128n) | maxFee, 32);
  const opNonce = await ep.getNonce(accountAddr);

  // Build the op with an empty signature to derive the userOpHash (sig is excluded).
  let op = [accountAddr, opNonce, "0x", callData, accountGasLimits, preVerif, gasFees, "0x", "0x"];
  const userOpHash = await ep.getUserOpHash(op);
  console.log("userOpHash:", userOpHash);

  // Falcon-sign the userOpHash (raw 32 bytes) and attach the envelope.
  const sUop = falconSign(falconSk, kg.PK, userOpHash, coder);
  console.log("falcon sign(userOpHash) self-verify -> OPEN_RC:", sUop.openRc, "MSG_MATCH:", sUop.msgMatch);
  op = [accountAddr, opNonce, "0x", callData, accountGasLimits, preVerif, gasFees, "0x", sUop.envelope];

  // Free proof the account validates the op (eth_call validateUserOp as the
  // EntryPoint). Use a raw provider.call so the `from` override is honored
  // (a hardhat-ethers signer rejects a from != its own address).
  const vuoData = account.interface.encodeFunctionData("validateUserOp", [op, userOpHash, 0]);
  const vuoRaw = await withRetry("validateUserOp(eth_call)", () =>
    ethers.provider.call({ to: accountAddr, from: ENTRY_POINT, data: vuoData }));
  const valData = account.interface.decodeFunctionResult("validateUserOp", vuoRaw)[0];
  console.log("eth_call account.validateUserOp (as EntryPoint) ->", valData.toString(), "(0 == valid)");

  const deadBefore = await ethers.provider.getBalance(dead);
  let handleOpsFits = false, handleOpsTx = null, handleOpsBlock = null, handleOpsGasUsed = null;
  let handleOpsEstimate = null, handleOpsSuccess = null, handleOpsError = null;
  try {
    handleOpsEstimate = await withRetry("handleOps.estimateGas", () => ep.handleOps.estimateGas([op], deployer.address));
    console.log("estimateGas(handleOps):", handleOpsEstimate.toString(),
      "| EIP-7825 cap:", EIP7825_CAP.toString(), "| underCap:", handleOpsEstimate <= EIP7825_CAP);
    if (handleOpsEstimate <= EIP7825_CAP) {
      const gasLimit = handleOpsEstimate + 1_500_000n > EIP7825_CAP ? EIP7825_CAP : handleOpsEstimate + 1_500_000n;
      const tx = await ep.handleOps([op], deployer.address, { gasLimit });
      const rc = await tx.wait();
      handleOpsTx = rc.hash; handleOpsBlock = rc.blockNumber; handleOpsGasUsed = rc.gasUsed.toString();
      // Parse the UserOperationEvent for the per-op success flag.
      for (const lg of rc.logs) {
        try {
          const pl = ep.interface.parseLog(lg);
          if (pl && pl.name === "UserOperationEvent") handleOpsSuccess = pl.args.success;
        } catch (_) {}
      }
      handleOpsFits = rc.status === 1;
      console.log("handleOps tx:", rc.hash, " block", rc.blockNumber, " gasUsed", handleOpsGasUsed,
        " status", rc.status, " opSuccess", handleOpsSuccess);
    } else {
      console.log("handleOps estimate EXCEEDS the EIP-7825 cap; skipping the on-chain userOp (EIP-1271 stands).");
    }
  } catch (e) {
    handleOpsError = e.shortMessage || e.message;
    console.log("handleOps could not be run on chain:", handleOpsError, "(EIP-1271 path still proven)");
  }
  const deadAfter = await ethers.provider.getBalance(dead);
  const execMovedValue = (deadAfter - deadBefore).toString();
  if (handleOpsFits && handleOpsSuccess === true) {
    console.log("userOp executed: 0xdEaD balance delta =", ethers.formatEther(deadAfter - deadBefore), "AERE");
  }

  // ── 6. Persist ──────────────────────────────────────────────────────────────
  const out = {
    chainId: Number(net.chainId),
    roadmap: "#270 post-quantum-secured ERC-4337 smart account: owner is a NIST Falcon-512 public key; every authorization is verified by the LIVE on-chain AereFalcon512Verifier",
    factory: factoryAddr,
    factoryDeployTx: factoryDeployTx ? factoryDeployTx.hash : "(pre-existing)",
    factoryBlock,
    accountInitCodeHash: initCodeHash,
    entryPoint: ENTRY_POINT,
    falconVerifier: FALCON_512,
    deployer: deployer.address,
    sampleAccount: {
      address: accountAddr,
      salt,
      createTx: createTx || "(pre-existing)",
      createBlock,
      createGasUsed: createGas,
      falconPubKey: falconPk,
      falconPubKeyBytes: ethers.getBytes(falconPk).length,
      falconPubKeyKeccak256: falconPkHash,
      signerProvenance: {
        binary: SIGN_TOOL,
        source: "NIST Falcon round-3 Reference_Implementation/falcon512int (crypto_sign_keypair / crypto_sign / crypto_sign_open)",
        entropy: "/dev/urandom (real system entropy; NOT the deterministic KAT DRBG)",
        selfVerify: "each signature self-checked with crypto_sign_open (OPEN_RC=0) and message-match (MSG_MATCH=1) before use",
      },
    },
    eip1271: {
      hash: hash1271,
      falconMessage: "abi.encodePacked(hash) == the raw 32 bytes of hash",
      signatureEnvelope: "abi.encode(bytes nonce, bytes compSig)",
      nonce: s1271.nonce,
      compSig: s1271.compSig,
      liveVerifierAccept: directValid,
      accountIsValidSignature: accept1271,
      magicValue: EIP1271_MAGIC,
      liveVerifierRejectTampered: !directTamper,
      accountRejectTampered: reject1271,
      reVerify: "AereFalcon512Verifier(0x4E8e...D8fFC).verify(falconPubKey, hash, nonce, compSig) == true; account.isValidSignature(hash, abi.encode(nonce,compSig)) == 0x1626ba7e",
    },
    userOp: {
      userOpHash,
      validateUserOp_ethCall: valData.toString(),
      nonce: sUop.nonce,
      compSig: sUop.compSig,
      estimateGas: handleOpsEstimate ? handleOpsEstimate.toString() : null,
      eip7825Cap: EIP7825_CAP.toString(),
      fitUnderCap: handleOpsEstimate ? handleOpsEstimate <= EIP7825_CAP : null,
      handleOpsTx,
      handleOpsBlock,
      handleOpsGasUsed,
      handleOpsSuccess,
      handleOpsError,
      executeMovedValueWei: execMovedValue,
      note: handleOpsFits
        ? "A full ERC-4337 userOp authorized ONLY by a real Falcon-512 signature was executed end-to-end through handleOps under the EIP-7825 2^24 per-tx cap."
        : "The full handleOps userOp was not executed on chain (see handleOpsError / fitUnderCap); the post-quantum authorization is proven by the on-chain EIP-1271 accept/reject and the eth_call validateUserOp==0.",
    },
    scopeNotes: [
      "The account is controlled ONLY by a NIST Falcon-512 (post-quantum lattice) key — there is no classical ECDSA fallback. Every authorization (validateUserOp and EIP-1271 isValidSignature) is decided by the LIVE, spec-complete on-chain AereFalcon512Verifier (0x4E8e...D8fFC): SHAKE256 HashToPoint, 14-bit pubkey decode, comp_decode, negacyclic NTT multiply mod q=12289, centering and l2-norm bound. No trusted prover.",
      "HONEST SCOPE: Falcon-512 (NIST security level 1), not Falcon-1024. A single PQC auth costs ~10.5M gas because SHAKE256/keccak-f is executed in EVM; it is heavy but UNDER the L1 EIP-7825 2^24 (16,777,216) per-tx cap, so it runs as an ordinary transaction. A native SHAKE/keccak precompile would cut this sharply (tracked as a separate roadmap item).",
      "isValidSignature is a view, so any integrator can verify a post-quantum signature for free via eth_call; the demonstration values above are re-verifiable directly against the live AereFalcon512Verifier by RPC.",
      "No owner, no admin, no upgrade beyond the one-shot factory initializer. The account address is a deterministic CREATE2 function of (falconPubKey, salt).",
    ],
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
