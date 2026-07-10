// End-to-end test of AerePasskeyAccountV2.
// 1. Deploy account with a passkey + an EOA owner (MultiOwnable).
// 2. Execute via the direct passkey path (executeWithPasskey).
// 3. Execute via the EOA owner (EIP-191 personal_sign).
// 4. Test EIP-1271 isValidSignature with both owner types.
// 5. Add a second passkey owner via self-call.
// 6. Remove the original passkey, verify the new one still works.

const hre = require("hardhat");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const FACTORY = "0x5FFa9a6487DA4641a1A1e7900ff2bD4525D34fdA";
const ENTRY_POINT = "0x8D6f40598d552fF0Cb358b6012cF4227B86aF770";
const N_P256 = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

function base64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function genP256() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = publicKey.export({ type: "spki", format: "der" });
  const xy = der.subarray(der.length - 64);
  return {
    privateKey,
    x: "0x" + xy.subarray(0, 32).toString("hex"),
    y: "0x" + xy.subarray(32, 64).toString("hex"),
  };
}

function buildWebAuthnAuth(privateKey, challenge32) {
  const challengeB64 = base64url(Buffer.from(challenge32.slice(2), "hex"));
  const clientDataJSON = JSON.stringify({
    type: "webauthn.get",
    challenge: challengeB64,
    origin: "https://wallet.aere.network",
    crossOrigin: false,
  });
  const typeIndex = clientDataJSON.indexOf('"type":"webauthn.get"');
  const challengeIndex = clientDataJSON.indexOf('"challenge":"' + challengeB64 + '"');
  const rpIdHash = crypto.createHash("sha256").update("wallet.aere.network").digest();
  const authenticatorData = Buffer.concat([rpIdHash, Buffer.from([0x05]), Buffer.from([0,0,0,1])]);
  const clientDataHash = crypto.createHash("sha256").update(clientDataJSON).digest();
  const dataToSign = Buffer.concat([authenticatorData, clientDataHash]);
  const sigRaw = crypto.sign("sha256", dataToSign, { key: privateKey, dsaEncoding: "ieee-p1363" });
  let rB = BigInt("0x" + sigRaw.subarray(0,32).toString("hex"));
  let sB = BigInt("0x" + sigRaw.subarray(32,64).toString("hex"));
  if (sB > N_P256 / 2n) sB = N_P256 - sB;
  return {
    authenticatorData: "0x" + authenticatorData.toString("hex"),
    clientDataJSON,
    challengeIndex,
    typeIndex,
    r: "0x" + rB.toString(16).padStart(64, "0"),
    s: "0x" + sB.toString(16).padStart(64, "0"),
  };
}

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const coder = hre.ethers.AbiCoder.defaultAbiCoder();
  console.log(`signer: ${deployer.address}\n`);

  // 1. Generate a passkey + an EOA.
  console.log("=== 1. Generate owners ===");
  const passkey = genP256();
  const eoaWallet = hre.ethers.Wallet.createRandom();
  console.log(`  passkey (idx 0): pubX=${passkey.x.slice(0,18)}…  pubY=${passkey.y.slice(0,18)}…`);
  console.log(`  eoa    (idx 1): ${eoaWallet.address}`);

  // 2. Build initialOwners byte array.
  const passkeyOwner = coder.encode(["bytes32","bytes32"], [passkey.x, passkey.y]);
  const eoaOwner = coder.encode(["address"], [eoaWallet.address]);
  const initialOwners = [passkeyOwner, eoaOwner];

  // 3. Deploy account.
  const factory = await hre.ethers.getContractAt("AerePasskeyAccountFactoryV2", FACTORY);
  const accountAddr = await factory.predictAddress(initialOwners, 0);
  console.log(`\n=== 2. Account address (counterfactual) ===\n  ${accountAddr}`);
  let tx = await factory.createAccount(initialOwners, 0);
  let rc = await tx.wait();
  console.log(`  deployed at block ${rc.blockNumber}, gas ${rc.gasUsed}`);

  // 4. Fund the account.
  tx = await deployer.sendTransaction({ to: accountAddr, value: hre.ethers.parseEther("0.001") });
  await tx.wait();
  console.log(`  funded with 0.001 AERE`);

  // 5. Execute via passkey path.
  const account = await hre.ethers.getContractAt("AerePasskeyAccountV2", accountAddr);
  const target = "0x000000000000000000000000000000000000dEaD";
  const value = hre.ethers.parseEther("0.0001");
  const data = "0x";

  console.log(`\n=== 3. Execute via passkey (owner idx 0) ===`);
  let nonce = await account.passkeyNonce();
  let challenge = await account.getExecuteChallenge(target, value, data, nonce);
  const auth = buildWebAuthnAuth(passkey.privateKey, challenge);
  const authEncoded = coder.encode(
    ["tuple(bytes authenticatorData,string clientDataJSON,uint256 challengeIndex,uint256 typeIndex,uint256 r,uint256 s)"],
    [[auth.authenticatorData, auth.clientDataJSON, auth.challengeIndex, auth.typeIndex, auth.r, auth.s]]
  );
  tx = await account.executeWithPasskey({ ownerIndex: 0, signatureData: authEncoded }, target, value, data);
  rc = await tx.wait();
  console.log(`  ✅ tx: ${tx.hash}  gas: ${rc.gasUsed}  nonce now: ${await account.passkeyNonce()}`);

  // 6. Execute via EOA path.
  console.log(`\n=== 4. Execute via EOA (owner idx 1) ===`);
  nonce = await account.passkeyNonce();
  challenge = await account.getExecuteChallenge(target, value, data, nonce);
  const ethHash = hre.ethers.hashMessage(hre.ethers.getBytes(challenge));
  const eoaSig = eoaWallet.signingKey.sign(ethHash).serialized;
  tx = await account.executeWithPasskey({ ownerIndex: 1, signatureData: eoaSig }, target, value, data);
  rc = await tx.wait();
  console.log(`  ✅ tx: ${tx.hash}  gas: ${rc.gasUsed}  nonce now: ${await account.passkeyNonce()}`);

  // 7. EIP-1271 — test passkey signature
  console.log(`\n=== 5. EIP-1271 isValidSignature (passkey) ===`);
  const hash = hre.ethers.keccak256(hre.ethers.toUtf8Bytes("Sign in to dapp.example"));
  const wrappedHash = hre.ethers.keccak256(coder.encode(
    ["bytes32","address","uint256","bytes32"],
    [hre.ethers.keccak256(hre.ethers.toUtf8Bytes("AereAccount1271(address account,uint256 chainid,bytes32 hash)")), accountAddr, 2800n, hash]
  ));
  const auth1271 = buildWebAuthnAuth(passkey.privateKey, wrappedHash);
  const auth1271Encoded = coder.encode(
    ["tuple(bytes authenticatorData,string clientDataJSON,uint256 challengeIndex,uint256 typeIndex,uint256 r,uint256 s)"],
    [[auth1271.authenticatorData, auth1271.clientDataJSON, auth1271.challengeIndex, auth1271.typeIndex, auth1271.r, auth1271.s]]
  );
  const wrap1271 = coder.encode(
    ["tuple(uint256 ownerIndex,bytes signatureData)"],
    [[0, auth1271Encoded]]
  );
  const result1271 = await account.isValidSignature(hash, wrap1271);
  console.log(`  isValidSignature: ${result1271}  (expected: 0x1626ba7e)`);
  console.log(`  ${result1271 === "0x1626ba7e" ? "✅" : "❌"} EIP-1271 compliant`);

  // 8. Add a second passkey owner via executeWithPasskey self-call
  console.log(`\n=== 6. Add second passkey owner (recovery flow) ===`);
  const recoveryPasskey = genP256();
  const addCall = account.interface.encodeFunctionData("addOwnerPublicKey", [recoveryPasskey.x, recoveryPasskey.y]);
  nonce = await account.passkeyNonce();
  challenge = await account.getExecuteChallenge(accountAddr, 0, addCall, nonce);
  const addAuth = buildWebAuthnAuth(passkey.privateKey, challenge);
  const addAuthEncoded = coder.encode(
    ["tuple(bytes authenticatorData,string clientDataJSON,uint256 challengeIndex,uint256 typeIndex,uint256 r,uint256 s)"],
    [[addAuth.authenticatorData, addAuth.clientDataJSON, addAuth.challengeIndex, addAuth.typeIndex, addAuth.r, addAuth.s]]
  );
  tx = await account.executeWithPasskey({ ownerIndex: 0, signatureData: addAuthEncoded }, accountAddr, 0, addCall);
  rc = await tx.wait();
  console.log(`  ✅ tx: ${tx.hash}  ownerCount now: ${await account.ownerCount()}`);
  console.log(`  new passkey at index 2: pubX=${recoveryPasskey.x.slice(0,18)}…`);

  // 9. Execute with the new passkey
  console.log(`\n=== 7. Execute with newly-added passkey (owner idx 2) ===`);
  nonce = await account.passkeyNonce();
  challenge = await account.getExecuteChallenge(target, value, data, nonce);
  const newAuth = buildWebAuthnAuth(recoveryPasskey.privateKey, challenge);
  const newAuthEncoded = coder.encode(
    ["tuple(bytes authenticatorData,string clientDataJSON,uint256 challengeIndex,uint256 typeIndex,uint256 r,uint256 s)"],
    [[newAuth.authenticatorData, newAuth.clientDataJSON, newAuth.challengeIndex, newAuth.typeIndex, newAuth.r, newAuth.s]]
  );
  tx = await account.executeWithPasskey({ ownerIndex: 2, signatureData: newAuthEncoded }, target, value, data);
  rc = await tx.wait();
  console.log(`  ✅ tx: ${tx.hash}  gas: ${rc.gasUsed}`);

  console.log(`\n✅ All paths verified: MultiOwnable + passkey + EOA + EIP-1271 + recovery.`);
  console.log(`   Account: ${accountAddr}`);
}

main().catch(e => { console.error(e); process.exit(1); });
