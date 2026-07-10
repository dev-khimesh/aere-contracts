// validator-onboarding-dryrun.js
//
// READ-ONLY candidate validator pre-flight check for AERE Chain 2800 (QBFT, Besu).
// It performs NO state changes: it only issues eth_* / net_* / web3_* / admin_* /
// qbft_* JSON-RPC reads against a candidate node and against the canonical RPC.
// It never sends a transaction, never proposes a validator vote, and never touches
// any private key. Safe to run at any time, including against a live validator.
//
// What it checks for a candidate node before you vote it into the validator set:
//   1. Candidate RPC is reachable and reports the RIGHT chain (chainId 2800).
//   2. Candidate client version (should be the pinned Besu build).
//   3. Candidate block height vs the canonical head (is it fully synced? lag?).
//   4. Candidate peer count (is it actually connected to the network?).
//   5. Candidate enode (from admin_nodeInfo, if the ADMIN API is exposed).
//   6. The consensus signer address the candidate will sign blocks with
//      (derived from the enode public key: node key == QBFT signing key in Besu),
//      or an address you pass explicitly.
//   7. Whether that signer address is ALREADY in the canonical validator set.
//
// Usage (run from the contracts repo so `require("ethers")` resolves):
//   node scripts/validator-onboarding-dryrun.js <candidateRpcUrl> [expectedSignerAddr] [canonicalRpcUrl]
//
// Examples:
//   node scripts/validator-onboarding-dryrun.js http://candidate-node:8545
//   node scripts/validator-onboarding-dryrun.js http://candidate:8545 0xNEWVALIDATOR... https://rpc.aere.network
//
// Exit code: 0 if the candidate is reachable and on the right chain (even if it is
// still syncing or not yet a validator); 1 if the candidate is unreachable or on the
// wrong chain (a hard NO-GO). This is a diagnostic, so a "not yet synced" result is
// reported as a WARN, not a failure.

const { ethers } = require("ethers");

const CHAIN_ID = 2800n;
const DEFAULT_CANONICAL = "https://rpc.aere.network";
const REQ_TIMEOUT_MS = 8000;
// Known live validator set at time of writing (verify live with qbft_getValidatorsByBlockNumber).
const KNOWN_VALIDATORS = [
  "0xb5e768cB3117ea25175F51Aa956b48691025C2A8",
  "0xf73Bbbd26a82dBc769066550D8D4585eab2fc00D",
  "0x4bF6f91D84B37454544279cBa152581Ed6820044",
];

function providerFor(url) {
  const fr = new ethers.FetchRequest(url);
  fr.timeout = REQ_TIMEOUT_MS;
  // Pin an assumed network (2800) so ethers never runs its own noisy auto-detect/retry
  // loop. We still validate the candidate's REAL chainId with an explicit eth_chainId
  // read below, so a wrong-chain candidate is still caught. This only silences ethers'
  // internal bookkeeping.
  const net = new ethers.Network("aere", CHAIN_ID);
  return new ethers.JsonRpcProvider(fr, net, { staticNetwork: net, batchMaxCount: 1 });
}

async function tryCall(provider, method, params = []) {
  try {
    return { ok: true, value: await provider.send(method, params) };
  } catch (e) {
    return { ok: false, err: (e && e.shortMessage) || (e && e.message) || String(e) };
  }
}

// enode://<128 hex pubkey>@host:port  ->  0x-address of the signing key
function enodeToSigner(enode) {
  const m = /^enode:\/\/([0-9a-fA-F]{128})@/.exec(enode || "");
  if (!m) return null;
  try {
    return ethers.getAddress(ethers.computeAddress("0x04" + m[1]));
  } catch (_) {
    return null;
  }
}

function line(sym, label, value) {
  console.log(`  [${sym}] ${label}${value !== undefined ? ": " + value : ""}`);
}

async function main() {
  const candidateUrl = process.argv[2];
  const expectedAddrArg = process.argv[3];
  const canonicalUrl = process.argv[4] || DEFAULT_CANONICAL;

  if (!candidateUrl) {
    console.error("Usage: node scripts/validator-onboarding-dryrun.js <candidateRpcUrl> [expectedSignerAddr] [canonicalRpcUrl]");
    process.exit(2);
  }

  console.log("AERE validator onboarding dry-run (READ-ONLY, no state changes)");
  console.log("Candidate RPC :", candidateUrl);
  console.log("Canonical RPC :", canonicalUrl);
  console.log("");

  let hardFail = false;
  const cand = providerFor(candidateUrl);
  const canon = providerFor(canonicalUrl);

  // --- Candidate: chain id ---
  console.log("Candidate node");
  const cidRes = await tryCall(cand, "eth_chainId");
  if (!cidRes.ok) {
    line("FAIL", "eth_chainId", cidRes.err);
    line("FAIL", "candidate RPC unreachable. This is a hard NO-GO.");
    console.log("");
    process.exit(1);
  }
  const candChainId = BigInt(cidRes.value);
  if (candChainId === CHAIN_ID) {
    line("PASS", "chainId", candChainId.toString() + " (2800, correct)");
  } else {
    line("FAIL", "chainId", candChainId.toString() + " (expected 2800). WRONG CHAIN, hard NO-GO.");
    hardFail = true;
  }

  // --- Candidate: client version ---
  const verRes = await tryCall(cand, "web3_clientVersion");
  if (verRes.ok) {
    const isBesu = /besu/i.test(verRes.value);
    line(isBesu ? "PASS" : "WARN", "clientVersion", verRes.value + (isBesu ? "" : " (expected a besu/... build)"));
  } else {
    line("WARN", "web3_clientVersion unavailable", verRes.err);
  }

  // --- Candidate: block height ---
  let candHeight = null;
  const cbnRes = await tryCall(cand, "eth_blockNumber");
  if (cbnRes.ok) {
    candHeight = Number(BigInt(cbnRes.value));
    line("INFO", "candidate block height", candHeight.toString());
  } else {
    line("WARN", "eth_blockNumber unavailable", cbnRes.err);
  }

  // --- Candidate: sync status ---
  const syncRes = await tryCall(cand, "eth_syncing");
  if (syncRes.ok) {
    if (syncRes.value === false) {
      line("PASS", "eth_syncing", "false (node reports it is caught up)");
    } else {
      line("WARN", "eth_syncing", JSON.stringify(syncRes.value) + " (still importing, do NOT vote in yet)");
    }
  }

  // --- Candidate: peers ---
  const pcRes = await tryCall(cand, "net_peerCount");
  if (pcRes.ok) {
    const peers = Number(BigInt(pcRes.value));
    line(peers >= 1 ? "PASS" : "WARN", "net_peerCount", peers.toString() + (peers < 1 ? " (isolated, will not sync)" : ""));
  } else {
    line("WARN", "net_peerCount unavailable", pcRes.err);
  }

  // --- Candidate: enode + derived signer (ADMIN api optional) ---
  let derivedSigner = null;
  const niRes = await tryCall(cand, "admin_nodeInfo");
  if (niRes.ok && niRes.value && niRes.value.enode) {
    line("INFO", "enode", niRes.value.enode);
    derivedSigner = enodeToSigner(niRes.value.enode);
    if (derivedSigner) line("INFO", "derived consensus signer (node key == QBFT signing key)", derivedSigner);
  } else {
    line("INFO", "admin_nodeInfo not exposed", "(ADMIN api off on candidate; pass the signer address as arg 2)");
  }

  const expectedAddr = (expectedAddrArg && ethers.isAddress(expectedAddrArg))
    ? ethers.getAddress(expectedAddrArg)
    : derivedSigner;
  if (expectedAddrArg && !ethers.isAddress(expectedAddrArg)) {
    line("WARN", "provided expectedSignerAddr is not a valid address", expectedAddrArg);
  }

  // --- Canonical: head + validator set ---
  console.log("");
  console.log("Canonical network");
  let canonHead = null;
  const canbnRes = await tryCall(canon, "eth_blockNumber");
  if (canbnRes.ok) {
    canonHead = Number(BigInt(canbnRes.value));
    line("INFO", "canonical head", canonHead.toString());
  } else {
    line("WARN", "canonical eth_blockNumber unavailable", canbnRes.err);
  }

  if (candHeight !== null && canonHead !== null) {
    const lag = canonHead - candHeight;
    if (lag <= 3) line("PASS", "sync lag", lag + " blocks behind head (in sync)");
    else if (lag <= 50) line("WARN", "sync lag", lag + " blocks behind head (let it catch up before voting in)");
    else line("WARN", "sync lag", lag + " blocks behind head (NOT synced, do NOT vote in)");
  }

  const valRes = await tryCall(canon, "qbft_getValidatorsByBlockNumber", ["latest"]);
  let validators = null;
  if (valRes.ok && Array.isArray(valRes.value)) {
    validators = valRes.value.map((a) => ethers.getAddress(a));
    line("INFO", "current validator set size", validators.length.toString());
    validators.forEach((v, i) => line("INFO", "  validator[" + i + "]", v));
  } else {
    line("WARN", "qbft_getValidatorsByBlockNumber unavailable", valRes.err || "unexpected response");
    validators = KNOWN_VALIDATORS.map((a) => ethers.getAddress(a));
    line("INFO", "falling back to last-known set", validators.length + " entries");
  }

  // --- Membership verdict ---
  console.log("");
  console.log("Verdict");
  if (!expectedAddr) {
    line("WARN", "signer address unknown", "could not derive from enode and none passed as arg 2; membership check skipped");
  } else {
    const inSet = validators.some((v) => v.toLowerCase() === expectedAddr.toLowerCase());
    if (inSet) {
      line("INFO", "signer " + expectedAddr, "is ALREADY in the validator set (no vote needed)");
    } else {
      line("PASS", "signer " + expectedAddr, "is NOT yet a validator (candidate for onboarding)");
    }
  }

  if (hardFail) {
    line("FAIL", "one or more hard checks failed. Do NOT propose this node.");
    process.exit(1);
  }
  line("OK", "read-only dry-run complete. No state was changed.");
  process.exit(0);
}

main().catch((e) => {
  console.error("dry-run error:", (e && e.message) || e);
  process.exit(1);
});
