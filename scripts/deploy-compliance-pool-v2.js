// deploy-compliance-pool-v2.js
//
// Bug-fix redeploy of AereCompliancePool (finding F8, challenge bond unrecoverable).
//   V1 0x79735c31F289F7A4d6Be3E02aaB70B544796D41d has 0 deposits, so a fresh empty
//   pool safely supersedes it. Privacy-pool + Merkle tree + SP1 verifier reference +
//   Travel-Rule logic are byte-identical; the SAME deployed SP1 verifier is reused.
//
// F8 fix: an UPHELD challenger (Foundation fails to dismiss within the window) is
//   REFUNDED and the root is permanently rejected; only a DISMISSED (provably-bad)
//   challenge is burned. V1 burned on dismissal and locked the bond forever on an
//   upheld challenge — honest challengers always lost.
//
// This script:
//   1. Deploys the CANONICAL AereCompliancePoolV2 (TOKEN=WAERE, DENOM=1 WAERE,
//      FOUNDATION=Foundation multisig, VERIFIER=the existing SP1 verifier, 24h window).
//   2. Deploys a deployer-owned DEMO twin (TOKEN=harness ERC20 so the deployer can
//      post the 100-token bond, FOUNDATION=deployer, short window) with byte-identical
//      logic (immutableReferences-masked runtime compare).
//   3. DEMONSTRATES live: an UPHELD challenger gets the bond back + root rejected;
//      a DISMISSED (bad) challenge is burned to dEaD; timing guards hold.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-compliance-pool-v2.js --network aere

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;

const OUT = path.join(__dirname, "..", "deployments", "compliance-pool-v2.json");

const WAERE        = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8";
const FOUNDATION   = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const SP1_VERIFIER = "0xE2D3fa91b680E835c971761ba75Fde0204AEF95E"; // reuse existing
const V1_POOL      = "0x79735c31F289F7A4d6Be3E02aaB70B544796D41d";
const DENOM        = ethers.parseEther("1"); // 1 WAERE (matches V1)
const CANON_WINDOW = 86400;                  // 24h (matches V1 constant)
const DEMO_WINDOW  = 20;                      // short for the live demo
const DEAD         = "0x000000000000000000000000000000000000dEaD";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function revertOf(e) { return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message; }

const FQ_POOL = "contracts/compliance/AereCompliancePoolV2.sol:AereCompliancePoolV2";

async function immInfo(fq) {
  const bi = await hre.artifacts.getBuildInfo(fq);
  const [src, name] = fq.split(":");
  const dep = bi.output.contracts[src][name].evm.deployedBytecode;
  const refs = dep.immutableReferences || {};
  const regions = [];
  for (const k of Object.keys(refs)) for (const r of refs[k]) regions.push([r.start, r.length]);
  return { regions, artifact: "0x" + dep.object };
}
function maskHex(hex, regions) {
  const b = Buffer.from(hex.slice(2), "hex");
  for (const [start, len] of regions) for (let i = 0; i < len; i++) b[start + i] = 0;
  return "0x" + b.toString("hex");
}
async function proveIdentity(fq, addr) {
  const { regions, artifact } = await immInfo(fq);
  const onchain = await ethers.provider.getCode(addr);
  const match = maskHex(onchain, regions) === maskHex(artifact, regions);
  return { match, onchainBytes: (onchain.length - 2) / 2, artifactBytes: (artifact.length - 2) / 2, immRegions: regions.length };
}
async function tsNow() { return Number((await ethers.provider.getBlock("latest")).timestamp); }
async function waitSeconds(s) { await sleep(s * 1000); }
async function staticRevert(promiseFactory) {
  try { await promiseFactory(); return "(did not revert!)"; }
  catch (e) { return revertOf(e); }
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString(), "deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const P = await ethers.getContractFactory("AereCompliancePoolV2");

  // ───────────── 1. CANONICAL pool ─────────────
  console.log("\n== CANONICAL AereCompliancePoolV2 ==");
  const canon = await P.deploy(WAERE, DENOM, FOUNDATION, SP1_VERIFIER, CANON_WINDOW);
  await canon.waitForDeployment();
  const canonAddr = await canon.getAddress();
  const crc = await canon.deploymentTransaction().wait();
  console.log("deployed:", canonAddr, "tx", crc.hash, "block", crc.blockNumber, "status", crc.status);
  if (crc.status !== 1) throw new Error("canonical pool deploy failed");
  const canonRead = {
    TOKEN: await canon.TOKEN(),
    DENOMINATION: (await canon.DENOMINATION()).toString(),
    FOUNDATION: await canon.FOUNDATION(),
    VERIFIER: await canon.VERIFIER(),
    ASSOCIATION_ROOT_CHALLENGE_WINDOW: (await canon.ASSOCIATION_ROOT_CHALLENGE_WINDOW()).toString(),
    CHALLENGE_BOND: (await canon.CHALLENGE_BOND()).toString(),
    depositCount: (await canon.depositCount()).toString(),
    POOL_ID: await canon.POOL_ID(),
    latestDepositRoot: await canon.latestDepositRoot(),
  };
  console.log("read:", JSON.stringify(canonRead));
  if (canonRead.TOKEN.toLowerCase() !== WAERE.toLowerCase()) throw new Error("TOKEN mismatch");
  if (canonRead.FOUNDATION.toLowerCase() !== FOUNDATION.toLowerCase()) throw new Error("FOUNDATION mismatch");
  if (canonRead.VERIFIER.toLowerCase() !== SP1_VERIFIER.toLowerCase()) throw new Error("VERIFIER mismatch (must reuse SP1 verifier)");
  const canonId = await proveIdentity(FQ_POOL, canonAddr);
  console.log("pool identity vs artifact (masked):", JSON.stringify(canonId));
  if (!canonId.match) throw new Error("canonical pool bytecode != artifact");

  // ───────────── 2. DEMO twin (deployer-owned, harness token, short window) ─────────────
  console.log("\n== DEMO twin AereCompliancePoolV2 (FOUNDATION=deployer, harness token) ==");
  const T = await ethers.getContractFactory("MockERC20Lending");
  const demoToken = await T.deploy("CPDEMO", "CPDEMO", 18);
  await demoToken.waitForDeployment();
  const demoTokenAddr = await demoToken.getAddress();
  await (await demoToken.mint(deployer.address, ethers.parseEther("10000"))).wait();
  console.log("demo bond token:", demoTokenAddr, "(throwaway harness ERC20, not a product token)");

  const twin = await P.deploy(demoTokenAddr, DENOM, deployer.address, SP1_VERIFIER, DEMO_WINDOW);
  await twin.waitForDeployment();
  const twinAddr = await twin.getAddress();
  const trc = await twin.deploymentTransaction().wait();
  console.log("demo twin:", twinAddr, "tx", trc.hash);
  const twinId = await proveIdentity(FQ_POOL, twinAddr);
  const { regions: pReg } = await immInfo(FQ_POOL);
  const canonMasked = maskHex(await ethers.provider.getCode(canonAddr), pReg);
  const twinMasked  = maskHex(await ethers.provider.getCode(twinAddr), pReg);
  const logicIdentical = canonMasked === twinMasked;
  console.log("canonical == twin (masked):", logicIdentical, "| twin identity:", JSON.stringify(twinId));
  if (!logicIdentical) throw new Error("canonical/twin logic differ");

  const BOND = await twin.CHALLENGE_BOND();
  await (await demoToken.approve(twinAddr, ethers.MaxUint256)).wait();

  // ───────────── 3a. UPHELD challenge → bond refunded + root rejected ─────────────
  console.log("\n== F8 demo A: UPHELD challenge refunded, root rejected ==");
  const rootA = ethers.id("assoc-set:demo-upheld");
  await (await twin.proposeAssociationRoot(rootA)).wait();
  const balBeforeA = await demoToken.balanceOf(deployer.address);
  const chA = await (await twin.challengeAssociationRoot(rootA, "fraudulent association set")).wait();
  const balAfterChallenge = await demoToken.balanceOf(deployer.address);
  const poolHeld = await demoToken.balanceOf(twinAddr);
  console.log("challenge tx", chA.hash, "| challenger paid bond:", (balBeforeA - balAfterChallenge).toString(), "| pool holds:", poolHeld.toString());

  const reclaimEarly = await staticRevert(() => twin.reclaimUpheldChallenge.staticCall(rootA));
  console.log("reclaim before window (should revert DismissalWindowOpen):", reclaimEarly);

  console.log("waiting", DEMO_WINDOW + 4, "s for the dismissal window to elapse...");
  await waitSeconds(DEMO_WINDOW + 4);

  const dismissLate = await staticRevert(() => twin.dismissAssociationRootChallenge.staticCall(rootA));
  console.log("Foundation dismiss after window (should revert DismissalWindowClosed):", dismissLate);

  const rc = await (await twin.reclaimUpheldChallenge(rootA)).wait();
  const balAfterReclaim = await demoToken.balanceOf(deployer.address);
  const publishRejected = await staticRevert(() => twin.publishAssociationRoot.staticCall(rootA));
  const upheld = {
    root: rootA, proposeTx: chA.hash, challengeTx: chA.hash, reclaimTx: rc.hash,
    bondRefunded: (balAfterReclaim - balAfterChallenge).toString(),
    challengerWholeAgain: balAfterReclaim === balBeforeA,
    rootRejected: await twin.associationRootRejected(rootA),
    poolHeldAfter: (await demoToken.balanceOf(twinAddr)).toString(),
    reclaimBeforeWindowRevert: reclaimEarly,
    dismissAfterWindowRevert: dismissLate,
    publishRejectedRevert: publishRejected,
  };
  console.log("UPHELD result:", JSON.stringify(upheld));
  if (!upheld.challengerWholeAgain) throw new Error("F8: upheld challenger not refunded");
  if (!upheld.rootRejected) throw new Error("F8: upheld root not rejected");

  // ───────────── 3b. DISMISSED (bad) challenge → burned ─────────────
  console.log("\n== F8 demo B: DISMISSED (bad) challenge burned ==");
  const rootB = ethers.id("assoc-set:demo-dismissed");
  await (await twin.proposeAssociationRoot(rootB)).wait();
  const chB = await (await twin.challengeAssociationRoot(rootB, "griefing a valid set")).wait();
  const deadBefore = await demoToken.balanceOf(DEAD);
  const balBeforeDismiss = await demoToken.balanceOf(deployer.address);
  const dm = await (await twin.dismissAssociationRootChallenge(rootB)).wait();
  const deadAfter = await demoToken.balanceOf(DEAD);
  const balAfterDismiss = await demoToken.balanceOf(deployer.address);
  const dismissed = {
    root: rootB, challengeTx: chB.hash, dismissTx: dm.hash,
    burnedToDead: (deadAfter - deadBefore).toString(),
    challengerRefunded: (balAfterDismiss - balBeforeDismiss).toString(), // expect 0
    dismissCount: (await twin.associationRootDismissCount(rootB)).toString(),
  };
  console.log("DISMISSED result:", JSON.stringify(dismissed));
  if (deadAfter - deadBefore !== BOND) throw new Error("F8: dismissed bond not burned to dEaD");
  if (balAfterDismiss !== balBeforeDismiss) throw new Error("F8: griefer was wrongly refunded on dismissal");

  // valid root still publishes after the fresh window + no further challenge
  console.log("waiting", DEMO_WINDOW + 4, "s so the dismissed-then-quiet root can publish...");
  await waitSeconds(DEMO_WINDOW + 4);
  const pub = await (await twin.publishAssociationRoot(rootB)).wait();
  const rootBValid = await twin.isAssociationRootValid(rootB);
  console.log("publish(rootB) tx", pub.hash, "isAssociationRootValid(rootB):", rootBValid);

  // ───────────── write manifest ─────────────
  const out = {
    network: "AERE mainnet", chainId: Number(net.chainId),
    deployer: deployer.address, deployedAt: new Date().toISOString(),
    replaces: { AereCompliancePool_v1: V1_POOL, note: "V1 pool had 0 deposits; superseded by a fresh empty V2. V1 stays on-chain, harmless." },
    reusedSP1Verifier: SP1_VERIFIER,
    canonical: {
      AereCompliancePoolV2: canonAddr, deployTx: crc.hash, deployBlock: crc.blockNumber,
      read: canonRead, identityVsArtifactMasked: canonId,
      note: "Product pool. TOKEN=WAERE, DENOM=1 WAERE, FOUNDATION=Foundation multisig, VERIFIER=existing SP1 verifier, 24h challenge window. Merkle tree / deposit / withdraw / Travel-Rule logic identical to V1.",
    },
    identity: {
      canonicalEqualsTwinMasked: logicIdentical,
      twinIdentity: twinId,
      method: "runtime bytecode compared after zeroing solc immutableReferences byte-ranges; proves identical logic across differing immutables (FOUNDATION, TOKEN, window)",
    },
    demo: {
      twin: twinAddr, twinTx: trc.hash, harnessToken: demoTokenAddr, challengeWindowSeconds: DEMO_WINDOW,
      note: "Deployer-owned twin (FOUNDATION=deployer, TOKEN=harness ERC20) so Foundation-only calls can be driven live. Byte-identical logic to the canonical (masked compare above).",
      upheld, dismissed, dismissedRootPublishTx: pub.hash, dismissedRootValid: rootBValid,
    },
    fix: "F8 challenge bond unrecoverable: challengeAssociationRoot still pulls the 100-token bond; a DISMISSED (Foundation dismisses within the window) challenge is burned to dEaD exactly as V1 (anti-grief preserved); an UPHELD challenge (Foundation does NOT dismiss within ASSOCIATION_ROOT_CHALLENGE_WINDOW) can be finalised by anyone via reclaimUpheldChallenge — the bond is REFUNDED and the root is permanently rejected (safe default; a questioned set is never published).",
    residualRisk: [
      "Liveness assumption on the Foundation: it must dismiss BASELESS challenges within the challenge window, otherwise the challenge stands (root rejected, bond refunded). This is a fail-safe toward challengers and strictly better than V1, where honest challengers always lost. A griefer challenging a valid set still loses the bond (dismissed=burned).",
      "ASSOCIATION_ROOT_CHALLENGE_WINDOW is now a constructor immutable (was a 24h constant) so the demo twin could use a short window. The canonical uses 24h, matching V1 semantics. Tree parameters (TREE_DEPTH, ZERO_VALUE, keccak hashing) are unchanged, preserving SP1 circuit compatibility.",
      "MAX_DISMISSALS_PER_ROOT=2 retained from V1 (caps repeated dismiss cycles).",
    ],
    scopeNotes: [
      "NO NEW PRODUCT TOKEN. The harness ERC20 (CPDEMO) is a throwaway test fixture. The canonical pool denominates in existing WAERE.",
      "AereCompliancePool V1 (" + V1_POOL + ") stays on-chain (0 deposits, harmless). Point deposits/withdrawals at V2.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("\nSUMMARY canonical AereCompliancePoolV2:", canonAddr);
  console.log("balance left:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
}

main().catch((e) => { console.error(e); process.exit(1); });
