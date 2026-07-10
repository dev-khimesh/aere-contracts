// LIVE end-to-end proof of the AERE modular account stack on chain 2800.
// Requires deployments/modular-account.json (run deploy-modular-account.js first).
//
// Proof sequence (all REAL transactions through the LIVE AereEntryPointV2):
//   1. createAccount (CREATE2, root owner = deployer) + fund it.
//   2. installModule(1, sessionValidator) with a scoped session key.
//   3. Send a userOp signed ONLY by the session key through ep.handleOps
//      (deployer acts as bundler) executing an in-scope AerePingCounter.ping().
//   4. Read-only negative probe: an out-of-scope userOp REVERTS (staticCall).
//   5. Root-owner fallback userOp (0x00 prefix) executes.
//   6. installModule(2, socialRecovery) with 2 fresh funded guardians, M=2.
//   7. guardian1 initiateRecovery + guardian2 supportRecovery (real txs).
//   8. executeRecovery attempt sent AS A REAL TX with manual gasLimit:
//      the on-chain status-0 receipt PROVES the 48h timelock. No fake time.
//   9. Current owner cancelRecovery (real tx) to leave the account clean.
//
// Secrets policy: session/guardian throwaway private keys are written to
// deployments/modular-account-e2e-keys.json (dust-only wallets) and are NEVER
// printed to the console.
//
// Run (server): npx hardhat run deploy/test-modular-e2e.js --network aere

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const coder = () => hre.ethers.AbiCoder.defaultAbiCoder();

const VERIF_GAS = 500000n;
const CALL_GAS = 500000n;
const PRE_VERIF_GAS = 21000n;

function packUints(hi, lo) {
  return hre.ethers.toBeHex((hi << 128n) | lo, 32);
}

async function buildUserOp(ep, accountAddr, callData, maxFee) {
  return {
    sender: accountAddr,
    nonce: await ep.getNonce(accountAddr),
    initCode: "0x",
    callData,
    accountGasLimits: packUints(VERIF_GAS, CALL_GAS),
    preVerificationGas: PRE_VERIF_GAS,
    gasFees: packUints(maxFee, maxFee),
    paymasterAndData: "0x",
    signature: "0x",
  };
}

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const provider = hre.ethers.provider;
  const net = await provider.getNetwork();
  console.log(`chainId=${net.chainId}  deployer(root+bundler)=${deployer.address}`);
  console.log(`balance: ${hre.ethers.formatEther(await provider.getBalance(deployer.address))} AERE\n`);

  const depPath = path.join(__dirname, "..", "deployments", "modular-account.json");
  const dep = JSON.parse(fs.readFileSync(depPath, "utf8"));
  const ep = await hre.ethers.getContractAt("AereEntryPointV2", dep.aereEntryPointV2);
  const factory = await hre.ethers.getContractAt("AereModularAccountFactory", dep.aereModularAccountFactory);
  const validator = await hre.ethers.getContractAt("AereSessionKeyValidator", dep.aereSessionKeyValidator);
  const recovery = await hre.ethers.getContractAt("AereSocialRecoveryModule", dep.aereSocialRecoveryModule);
  const ping = await hre.ethers.getContractAt("AerePingCounter", dep.aerePingCounter);

  const feeData = await provider.getFeeData();
  const maxFee = feeData.gasPrice && feeData.gasPrice > 0n ? feeData.gasPrice : 10n ** 9n;
  console.log(`gasPrice for userOp maxFee: ${maxFee} wei`);

  const proofs = { chainId: Number(net.chainId), startedAt: new Date().toISOString(), txs: {} };

  // ---- 1. Create + fund the sample account ---------------------------------
  console.log("\n=== 1. Create sample account (CREATE2) ===");
  const salt = BigInt(process.env.MODULAR_SALT || Date.now());
  const accountAddr = await factory["getAddress(address,uint256)"](deployer.address, salt);
  console.log(`salt: ${salt}  counterfactual: ${accountAddr}`);
  let tx = await factory.createAccount(deployer.address, salt);
  let rc = await tx.wait();
  console.log(`createAccount tx: ${tx.hash}  block ${rc.blockNumber}`);
  proofs.txs.createAccount = tx.hash;
  proofs.account = accountAddr;
  proofs.salt = salt.toString();
  const account = await hre.ethers.getContractAt("AereModularAccount", accountAddr);
  console.log(`rootOwner: ${await account.rootOwner()}  entryPoint: ${await account.entryPoint()}`);

  tx = await deployer.sendTransaction({ to: accountAddr, value: hre.ethers.parseEther("0.02") });
  rc = await tx.wait();
  console.log(`funded 0.02 AERE tx: ${tx.hash}`);
  proofs.txs.fundAccount = tx.hash;

  // ---- 2. Install the session validator + register a scoped session key ------
  console.log("\n=== 2. Install session validator + session key ===");
  const sessionKey = hre.ethers.Wallet.createRandom();
  const now = Math.floor(Date.now() / 1000);
  const validUntil = now + 7 * 24 * 3600;
  const pingSel = ping.interface.getFunction("ping").selector;
  const initData = coder().encode(
    ["address", "uint48", "uint48", "uint256", "address[]", "bytes4[]"],
    [sessionKey.address, 0, validUntil, hre.ethers.parseEther("0.001"), [dep.aerePingCounter], [pingSel]]
  );
  tx = await account.installModule(1, dep.aereSessionKeyValidator, initData);
  rc = await tx.wait();
  console.log(`installModule(1, validator) tx: ${tx.hash}`);
  console.log(`session key (address only): ${sessionKey.address}, scope: ping.ping() only, until ${new Date(validUntil * 1000).toISOString()}`);
  proofs.txs.installSessionValidator = tx.hash;
  proofs.sessionKeyAddress = sessionKey.address;

  // ---- 3. THE proof: userOp signed ONLY by the session key --------------------
  console.log("\n=== 3. Session-key userOp through LIVE EntryPointV2 ===");
  const pingsBefore = await ping.pings();
  const callData = account.interface.encodeFunctionData("execute", [dep.aerePingCounter, 0, ping.interface.encodeFunctionData("ping")]);
  let op = await buildUserOp(ep, accountAddr, callData, maxFee);
  let opHash = await ep.getUserOpHash(op);
  let innerSig = await sessionKey.signMessage(hre.ethers.getBytes(opHash));
  op.signature = hre.ethers.concat(["0x01", dep.aereSessionKeyValidator, innerSig]);
  tx = await ep.handleOps([op], deployer.address);
  rc = await tx.wait();
  const pingsAfter = await ping.pings();
  const evt = rc.logs.map(l => { try { return ep.interface.parseLog(l); } catch { return null; } })
    .find(p => p && p.name === "UserOperationEvent");
  console.log(`handleOps tx: ${tx.hash}  block ${rc.blockNumber}`);
  console.log(`UserOperationEvent success=${evt ? evt.args.success : "?"}  pings ${pingsBefore} -> ${pingsAfter}`);
  if (!evt || !evt.args.success || pingsAfter !== pingsBefore + 1n) {
    throw new Error("session-key userOp did not execute successfully");
  }
  proofs.txs.sessionKeyUserOp = tx.hash;
  proofs.sessionKeyUserOpHash = opHash;

  // ---- 4. Read-only negative probe: out-of-scope selector must revert ----------
  console.log("\n=== 4. Negative probe (read-only): out-of-scope selector ===");
  const badCallData = account.interface.encodeFunctionData("execute", [dep.aerePingCounter, 0, ping.interface.encodeFunctionData("forbidden")]);
  op = await buildUserOp(ep, accountAddr, badCallData, maxFee);
  opHash = await ep.getUserOpHash(op);
  innerSig = await sessionKey.signMessage(hre.ethers.getBytes(opHash));
  op.signature = hre.ethers.concat(["0x01", dep.aereSessionKeyValidator, innerSig]);
  let negativeOk = false;
  try {
    await ep.handleOps.staticCall([op], deployer.address);
  } catch (e) {
    negativeOk = true;
    console.log(`out-of-scope userOp reverted as expected (staticCall): ${(e.message || "").slice(0, 120)}`);
  }
  if (!negativeOk) throw new Error("out-of-scope userOp did NOT revert - scope enforcement broken");
  proofs.negativeScopeProbe = "reverted-as-expected (eth_call)";

  // ---- 5. Root-owner fallback userOp (0x00 prefix) ------------------------------
  console.log("\n=== 5. Root-owner fallback userOp (0x00 prefix) ===");
  op = await buildUserOp(ep, accountAddr, callData, maxFee);
  opHash = await ep.getUserOpHash(op);
  const rootSig = await deployer.signMessage(hre.ethers.getBytes(opHash));
  op.signature = hre.ethers.concat(["0x00", rootSig]);
  tx = await ep.handleOps([op], deployer.address);
  rc = await tx.wait();
  console.log(`root fallback handleOps tx: ${tx.hash}  pings now: ${await ping.pings()}`);
  proofs.txs.rootFallbackUserOp = tx.hash;

  // ---- 6. Install social recovery with 2 fresh guardians ------------------------
  console.log("\n=== 6. Install social recovery module (2-of-2 guardians) ===");
  const guardian1 = hre.ethers.Wallet.createRandom().connect(provider);
  const guardian2 = hre.ethers.Wallet.createRandom().connect(provider);
  const newOwnerWallet = hre.ethers.Wallet.createRandom();
  for (const [name, g] of [["guardian1", guardian1], ["guardian2", guardian2]]) {
    tx = await deployer.sendTransaction({ to: g.address, value: hre.ethers.parseEther("0.005") });
    await tx.wait();
    console.log(`funded ${name} ${g.address} with 0.005 AERE (tx ${tx.hash})`);
  }
  const recInit = coder().encode(["address[]", "uint256"], [[guardian1.address, guardian2.address], 2]);
  tx = await account.installModule(2, dep.aereSocialRecoveryModule, recInit);
  rc = await tx.wait();
  console.log(`installModule(2, recovery) tx: ${tx.hash}`);
  proofs.txs.installRecoveryModule = tx.hash;
  proofs.guardians = [guardian1.address, guardian2.address];
  proofs.proposedNewOwner = newOwnerWallet.address;

  // ---- 7. Real guardian recovery round -------------------------------------------
  console.log("\n=== 7. initiateRecovery + supportRecovery (real guardian txs) ===");
  tx = await recovery.connect(guardian1).initiateRecovery(accountAddr, newOwnerWallet.address);
  rc = await tx.wait();
  console.log(`initiateRecovery (guardian1) tx: ${tx.hash}`);
  proofs.txs.initiateRecovery = tx.hash;
  tx = await recovery.connect(guardian2).supportRecovery(accountAddr);
  rc = await tx.wait();
  console.log(`supportRecovery (guardian2) tx: ${tx.hash}`);
  proofs.txs.supportRecovery = tx.hash;
  const active = await recovery.activeRecovery(accountAddr);
  console.log(`approvals: ${active.approvals}/2  executeAfter: ${new Date(Number(active.executeAfter) * 1000).toISOString()}`);

  // ---- 8. Timelock proof: executeRecovery MUST revert on-chain --------------------
  console.log("\n=== 8. executeRecovery before 48h: on-chain revert is the proof ===");
  try {
    await recovery.connect(guardian1).executeRecovery.staticCall(accountAddr);
    throw new Error("executeRecovery staticCall did NOT revert - timelock broken");
  } catch (e) {
    if ((e.message || "").includes("did NOT revert")) throw e;
    console.log(`staticCall reverted (TimelockNotElapsed): ${(e.message || "").slice(0, 140)}`);
  }
  // Send it for real with a manual gasLimit so the revert lands on-chain (status 0).
  // Raw-signed submission + deterministic hash: robust on Besu and on hardhat,
  // both of which surface reverting sends differently through ethers.
  const rawTx = await guardian1.signTransaction({
    to: dep.aereSocialRecoveryModule,
    data: recovery.interface.encodeFunctionData("executeRecovery", [accountAddr]),
    gasLimit: 300000,
    gasPrice: maxFee,
    nonce: await provider.getTransactionCount(guardian1.address),
    chainId: net.chainId,
    value: 0,
    type: 0,
  });
  const revertTxHash = hre.ethers.keccak256(rawTx);
  try {
    await provider.send("eth_sendRawTransaction", [rawTx]);
  } catch (e) {
    // Some nodes throw on reverting sends; the tx is still mined.
  }
  let revertReceipt = null;
  for (let i = 0; i < 60 && !revertReceipt; i++) {
    revertReceipt = await provider.getTransactionReceipt(revertTxHash);
    if (!revertReceipt) await new Promise(r => setTimeout(r, 1000));
  }
  if (!revertReceipt) throw new Error("could not obtain receipt for the timelock-revert tx");
  console.log(`executeRecovery tx: ${revertReceipt.hash}  status: ${revertReceipt.status} (0 = reverted = timelock enforced)`);
  if (revertReceipt.status !== 0) throw new Error("executeRecovery unexpectedly SUCCEEDED before the 48h timelock");
  console.log(`rootOwner unchanged: ${await account.rootOwner()}`);
  proofs.txs.executeRecoveryTimelockRevert = revertReceipt.hash;
  proofs.timelockRevertStatus = revertReceipt.status;

  // ---- 9. Owner cancels the pending recovery (clean state) -------------------------
  console.log("\n=== 9. cancelRecovery by current owner ===");
  tx = await recovery.connect(deployer).cancelRecovery(accountAddr);
  rc = await tx.wait();
  console.log(`cancelRecovery tx: ${tx.hash}`);
  proofs.txs.cancelRecovery = tx.hash;
  const afterCancel = await recovery.activeRecovery(accountAddr);
  console.log(`recovery active after cancel: ${afterCancel.active}`);

  // ---- Persist proofs + throwaway keys (keys file only, never console) --------------
  proofs.finishedAt = new Date().toISOString();
  const proofPath = path.join(__dirname, "..", "deployments", "modular-account-e2e.json");
  fs.writeFileSync(proofPath, JSON.stringify(proofs, null, 2));
  const keysPath = path.join(__dirname, "..", "deployments", "modular-account-e2e-keys.json");
  fs.writeFileSync(keysPath, JSON.stringify({
    warning: "Throwaway dust wallets for the modular-account live proof. Do not reuse.",
    sessionKey: { address: sessionKey.address, privateKey: sessionKey.privateKey },
    guardian1: { address: guardian1.address, privateKey: guardian1.privateKey },
    guardian2: { address: guardian2.address, privateKey: guardian2.privateKey },
    proposedNewOwner: { address: newOwnerWallet.address, privateKey: newOwnerWallet.privateKey },
  }, null, 2), { mode: 0o600 });
  console.log(`\nproofs written to ${proofPath}`);
  console.log(`throwaway keys written to ${keysPath} (mode 600, not printed)`);
  console.log("\nALL LIVE PROOFS COMPLETE");
  console.log(JSON.stringify(proofs, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
