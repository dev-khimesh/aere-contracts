// deploy-cancun-canary.js
//
// Deploys AereCancunCanary (solc 0.8.24, evmVersion=cancun via per-file
// hardhat override) on AERE Chain 2800 and proves every Cancun feature with
// REAL transactions:
//
//   tx 0  deploy            constructor self-tests TSTORE/TLOAD + MCOPY +
//                           BLOBHASH/BLOBBASEFEE (reverts on any failure)
//   tx 1  transientWriteAndRead(0xA3E3)  same-tx TSTORE+TLOAD round-trip,
//                           event TransientWithinTx(0xA3E3, 0xA3E3)
//   tx 2  transientReadOnly()            SEPARATE LATER tx reads the same
//                           slot, event TransientCrossTx(0) proves the EVM
//                           auto-reset of transient storage between txs
//   tx 3  guardedEnter(true)             transient reentrancy lock: inner
//                           self-call reverts, event
//                           ReentrancyLockProbe(true, true)
//   tx 4  mcopyCheck(777 random bytes)   MCOPY round-trip, event
//                           McopyChecked(len, h, h, true)
//   tx 5  blobProbe()                    event BlobProbed(0x0, blobBaseFee)
//
// plus read-only checks: deploySelfTest()==true, transientPeek()==0,
// lockPeek()==0, mcopyHash eth_call, PUSH0 opcode-walk of getCode().
//
// Idempotent: reuses deployments/cancun-canary.json if code already on-chain
// (proof txs are still re-sent so each run produces fresh receipts).
//
// Run (where the deployer key is configured):
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-cancun-canary.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "cancun-canary.json");

function countPush0(bytecodeHex) {
  const code = Buffer.from(bytecodeHex.replace(/^0x/, ""), "hex");
  let i = 0, push0 = 0;
  while (i < code.length) {
    const op = code[i];
    if (op === 0xfe) break; // INVALID: solc data/metadata section follows
    if (op === 0x5f) push0++;
    if (op >= 0x60 && op <= 0x7f) i += op - 0x60 + 1;
    i += 1;
  }
  return push0;
}

function parseEvents(iface, receipt) {
  return receipt.logs
    .map((l) => { try { return iface.parseLog(l); } catch { return null; } })
    .filter(Boolean);
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  let canary, address, deployTxHash = null, deployBlock = null;

  // idempotency: reuse if already deployed with code on-chain
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address) {
      const code = await ethers.provider.getCode(prev.address);
      if (code && code !== "0x") {
        console.log("already deployed at", prev.address, "- re-running proof txs against it");
        canary = await ethers.getContractAt("AereCancunCanary", prev.address);
        address = prev.address;
        deployTxHash = prev.deployTx || null;
        deployBlock = prev.block || null;
      }
    }
  }

  if (!canary) {
    const F = await ethers.getContractFactory("AereCancunCanary");
    canary = await F.deploy();
    await canary.waitForDeployment();
    address = await canary.getAddress();
    const dtx = canary.deploymentTransaction();
    const drc = await dtx.wait();
    deployTxHash = dtx.hash;
    deployBlock = drc.blockNumber;
    console.log("deployed:", address, "(tx", deployTxHash + ", block", deployBlock + ")");
    const ctorEvents = parseEvents(canary.interface, drc);
    const blobCtor = ctorEvents.find((e) => e.name === "BlobProbed");
    if (blobCtor) {
      console.log("constructor BlobProbed:", blobCtor.args.blobHash0, blobCtor.args.blobBaseFee.toString());
    }
  }

  // constructor self-test flag (immutable, set only if all opcodes passed)
  const selfTest = await canary.deploySelfTest();
  console.log("deploySelfTest():", selfTest);
  if (!selfTest) throw new Error("constructor self-test flag is false");

  // tx 1: same-tx TSTORE/TLOAD round-trip
  const V = 0xa3e3n;
  const tx1 = await canary.transientWriteAndRead(V);
  const rc1 = await tx1.wait();
  const ev1 = parseEvents(canary.interface, rc1).find((e) => e.name === "TransientWithinTx");
  console.log("tx1", tx1.hash, "TransientWithinTx:", ev1.args.written.toString(), "->", ev1.args.readBack.toString());
  if (ev1.args.written !== V || ev1.args.readBack !== V) throw new Error("TSTORE/TLOAD round-trip mismatch");

  // tx 2: SEPARATE tx must observe 0 (auto-reset between transactions)
  const tx2 = await canary.transientReadOnly();
  const rc2 = await tx2.wait();
  const ev2 = parseEvents(canary.interface, rc2).find((e) => e.name === "TransientCrossTx");
  console.log("tx2", tx2.hash, "TransientCrossTx observed:", ev2.args.observed.toString(),
    "(block", rc2.blockNumber, "vs tx1 block", rc1.blockNumber + ")");
  if (ev2.args.observed !== 0n) throw new Error("transient slot NOT reset between transactions");
  if (tx2.hash === tx1.hash) throw new Error("tx2 must be a separate transaction");

  // tx 3: transient reentrancy lock
  const tx3 = await canary.guardedEnter(true);
  const rc3 = await tx3.wait();
  const ev3 = parseEvents(canary.interface, rc3).filter((e) => e.name === "ReentrancyLockProbe");
  const outer = ev3.find((e) => e.args.attemptedReentry === true);
  console.log("tx3", tx3.hash, "ReentrancyLockProbe innerCallReverted:", outer.args.innerCallReverted);
  if (!outer.args.innerCallReverted) throw new Error("transient reentrancy lock did NOT block inner call");

  // tx 4: MCOPY round-trip
  const blobData = ethers.hexlify(ethers.randomBytes(777));
  const expectHash = ethers.keccak256(blobData);
  const tx4 = await canary.mcopyCheck(blobData);
  const rc4 = await tx4.wait();
  const ev4 = parseEvents(canary.interface, rc4).find((e) => e.name === "McopyChecked");
  console.log("tx4", tx4.hash, "McopyChecked ok:", ev4.args.ok, "len:", ev4.args.dataLen.toString());
  if (!ev4.args.ok || ev4.args.inputHash !== expectHash || ev4.args.copyHash !== expectHash) {
    throw new Error("MCOPY round-trip mismatch");
  }

  // tx 5: blob opcodes
  const tx5 = await canary.blobProbe();
  const rc5 = await tx5.wait();
  const ev5 = parseEvents(canary.interface, rc5).find((e) => e.name === "BlobProbed");
  console.log("tx5", tx5.hash, "BlobProbed blobhash(0):", ev5.args.blobHash0, "blobbasefee:", ev5.args.blobBaseFee.toString());
  if (ev5.args.blobHash0 !== ethers.ZeroHash) throw new Error("blobhash(0) must be zero on a chain with no blob txs");

  // read-only checks
  const peek = await canary.transientPeek();
  const lock = await canary.lockPeek();
  const [ih, ch] = await canary.mcopyHash("0x11223344");
  const code = await ethers.provider.getCode(address);
  const push0Count = countPush0(code);
  console.log("transientPeek():", peek.toString(), " lockPeek():", lock.toString());
  console.log("mcopyHash(eth_call) equal:", ih === ch);
  console.log("runtime code bytes:", (code.length - 2) / 2, " PUSH0 opcodes (opcode-walk):", push0Count,
    " has 5f80fd stub:", code.includes("5f80fd"));
  if (peek !== 0n || lock !== 0n) throw new Error("transient slots must read 0 from a fresh tx context");
  if (ih !== ch) throw new Error("mcopyHash eth_call mismatch");
  if (push0Count === 0) throw new Error("no PUSH0 found at opcode positions in runtime code");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereCancunCanary",
    purpose: "Cancun EVM canary: TSTORE/TLOAD (EIP-1153), MCOPY (EIP-5656), PUSH0 (EIP-3855), BLOBHASH/BLOBBASEFEE (EIP-4844/7516) proven live with real transactions",
    compiler: { solc: "0.8.24", evmVersion: "cancun", via: "per-file hardhat override, repo global stays 0.8.23" },
    address,
    deployTx: deployTxHash,
    block: deployBlock,
    codeBytes: (code.length - 2) / 2,
    push0OpcodeCount: push0Count,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    proofTxs: {
      "tx1 transientWriteAndRead(0xA3E3) same-tx TSTORE+TLOAD": tx1.hash,
      "tx2 transientReadOnly() separate tx, observed 0 (auto-reset)": tx2.hash,
      "tx3 guardedEnter(true) transient lock blocked inner reentry": tx3.hash,
      "tx4 mcopyCheck(777B) keccak round-trip ok": tx4.hash,
      "tx5 blobProbe() blobhash(0)=0x0": tx5.hash,
    },
    observed: {
      deploySelfTest: selfTest,
      transientCrossTxObserved: ev2.args.observed.toString(),
      reentrancyInnerCallReverted: outer.args.innerCallReverted,
      mcopyOk: ev4.args.ok,
      blobHash0: ev5.args.blobHash0,
      blobBaseFee: ev5.args.blobBaseFee.toString(),
    },
    notes: [
      "blobhash(0) == 0x0 is the EXPECTED value on AERE: QBFT L1, no blob (type-3) transactions are accepted, so no blob versioned hashes ever exist in a tx context.",
      "blobbasefee is the node-reported Cancun blob fee market value (protocol minimum 1 wei); recorded, not asserted.",
      "PUSH0 verification: opcode-walk (skips PUSH1..PUSH32 immediates, stops at first INVALID) so counted 0x5f bytes are genuine opcodes, plus the canonical 5f80fd (PUSH0 DUP1 REVERT) solc stub.",
      "Every successful call to this contract executes PUSH0 live, since the runtime is full of PUSH0 (solc 0.8.24 cancun target).",
    ],
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("ALL CANCUN CANARY PROOFS PASSED");
}

main().catch((e) => { console.error(e); process.exit(1); });
