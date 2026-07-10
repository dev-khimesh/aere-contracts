// probe-cancun-live-readonly.js
//
// ZERO-WRITE probe that proves the LIVE chain (default https://rpc.aere.network,
// chainId 2800) executes Cancun opcodes, without sending any transaction:
//
//   1. eth_call with the AereCancunCanary CREATION bytecode as `data` and no
//      `to`. The node executes the constructor, which self-tests
//      TSTORE/TLOAD, MCOPY, BLOBHASH(0) and BLOBBASEFEE (any failure
//      reverts), and returns the runtime bytecode.
//   2. eth_estimateGas on the same creation payload (independent execution
//      path through the node).
//   3. Opcode-walk of the returned runtime bytecode to count genuine PUSH0
//      (0x5f) opcodes (skipping PUSH1..PUSH32 immediates, stopping at the
//      first INVALID).
//
// Since the creation bytecode is compiled with solc 0.8.24 evmVersion=cancun,
// the constructor execution itself contains PUSH0, so a successful eth_call
// already proves PUSH0 executes live.
//
// Run (after `npx hardhat compile`), local or server, NO private key needed:
//   node scripts/probe-cancun-live-readonly.js
// Env: AERE_RPC_URL to override the RPC endpoint.

const fs = require("fs");
const path = require("path");

const RPC = process.env.AERE_RPC_URL || "https://rpc.aere.network";
const ARTIFACT = path.join(
  __dirname, "..", "artifacts", "contracts",
  "AereCancunCanary.sol", "AereCancunCanary.json"
);

let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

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

async function main() {
  if (!fs.existsSync(ARTIFACT)) {
    throw new Error("artifact missing; run `npx hardhat compile` first: " + ARTIFACT);
  }
  const { bytecode, deployedBytecode } = JSON.parse(fs.readFileSync(ARTIFACT, "utf8"));

  const chainId = parseInt(await rpc("eth_chainId", []), 16);
  const block0 = parseInt(await rpc("eth_blockNumber", []), 16);
  console.log("rpc     :", RPC);
  console.log("chainId :", chainId, chainId === 2800 ? "(AERE mainnet)" : "(WARNING: not 2800)");
  console.log("block   :", block0);

  // 1. eth_call of the creation bytecode: constructor self-test executes
  //    TSTORE/TLOAD + MCOPY + BLOBHASH + BLOBBASEFEE + PUSH0 on the live node.
  let callOk = false, runtime = "0x";
  try {
    runtime = await rpc("eth_call", [{ data: bytecode }, "latest"]);
    callOk = runtime && runtime.length > 2;
  } catch (e) {
    console.error("eth_call(creation) REVERTED or failed:", e.message);
  }
  console.log("eth_call(creation) executed constructor self-test:", callOk ? "PASS" : "FAIL");
  if (callOk) {
    const expected = deployedBytecode.toLowerCase();
    // immutable `deploySelfTest` is patched into the returned runtime, so
    // compare length + PUSH0 walk rather than strict equality.
    console.log("  returned runtime bytes:", (runtime.length - 2) / 2,
      "(artifact deployedBytecode:", (expected.length - 2) / 2 + ")");
    console.log("  PUSH0 opcodes in returned runtime:", countPush0(runtime));
  }

  // 2. eth_estimateGas of the same creation payload.
  let estimate = null;
  try {
    estimate = parseInt(await rpc("eth_estimateGas", [{ data: bytecode }]), 16);
  } catch (e) {
    console.error("eth_estimateGas(creation) failed:", e.message);
  }
  console.log("eth_estimateGas(creation):", estimate === null ? "FAIL" : `PASS (${estimate} gas)`);

  const pass = callOk && estimate !== null && countPush0(runtime) > 0;
  console.log(pass
    ? "\nVERDICT: live chain executes TSTORE/TLOAD, MCOPY, PUSH0, BLOBHASH, BLOBBASEFEE (read-only proof, zero writes)"
    : "\nVERDICT: NOT PROVEN, see failures above");
  process.exit(pass ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
