// deploy-agentic-v2-f13.js
//
// Closes audit finding F13 (AERE402Facilitator per-agent nonce namespace).
//
// F13: AERE402Facilitator (0xbA6e6700D629a5E3C885778a42885a944CA84E56) keyed
//      replay protection as consumed[agentId][nonce] — a SINGLE nonce namespace
//      shared by every provider settling against an agent. The documented
//      convention is a "monotonic nonce per provider-agent pair", so two
//      providers naturally collide (both start at 1). Once provider A settles
//      (agentId, nonce=1), provider B's fully valid, agent-signed (agentId,
//      nonce=1) toward a DIFFERENT payee reverts NonceAlreadyConsumed. No theft
//      — a legitimate settlement is wrongly blocked (denial of settlement).
//
// FIX: AERE402FacilitatorV2 keys replay per (agentId, payee, nonce). Because
//      AereAgent.debit is gated to the immutable AERE402_FACILITATOR, the V2
//      facilitator is cross-wired with an AereAgentV2 (logic-identical to V1)
//      whose AERE402_FACILITATOR points at the V2 facilitator.
//
// DEMONSTRATION (all on chain 2800):
//   V1 REPRO (live V1 pair):  payeeA settles (agentId,1); payeeB (agentId,1) ->
//                             reverts NonceAlreadyConsumed (collision).
//   V2 CORRECT (new V2 pair): payeeA settles (agentId,payeeA,1) AND payeeB
//                             settles (agentId,payeeB,1) — BOTH succeed; a true
//                             replay (agentId,payeeB,1) still reverts.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-agentic-v2-f13.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "agentic-v2-f13.json");

const WAERE_ADDR = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8";
const SINK_ADDR  = "0x69581B86A48161b067Ff4E01544780625B231676"; // AereSink
const V1_AGENT   = "0xE96396B4b596B3A74e4195Be12aADd5257863536";
const V1_FAC     = "0xbA6e6700D629a5E3C885778a42885a944CA84E56";

const AMOUNT = ethers.parseEther("0.004");

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}

async function signAuth(signerWallet, facAddr, chainId, v) {
  const domain = { name: "AERE402Facilitator", version: "1", chainId, verifyingContract: facAddr };
  const types = {
    PaymentAuth: [
      { name: "agentId", type: "uint256" },
      { name: "token", type: "address" },
      { name: "payee", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "resourceId", type: "bytes32" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  return signerWallet.signTypedData(domain, types, v);
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  console.log("chainId :", chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const WAERE = await ethers.getContractAt("contracts/WAERE.sol:WAERE", WAERE_ADDR);

  // ── cross-wired V2 deploy (AereAgentV2 at nonce n, FacilitatorV2 at n+1) ──
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const predictedFac = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  console.log("\npredicted FacilitatorV2:", predictedFac);

  const AgentV2 = await ethers.getContractFactory("AereAgentV2");
  const agentV2 = await AgentV2.deploy(predictedFac);
  await agentV2.waitForDeployment();
  const agentV2Addr = await agentV2.getAddress();
  const agRc = await agentV2.deploymentTransaction().wait();
  console.log("AereAgentV2:", agentV2Addr, "tx", agRc.hash, "block", agRc.blockNumber, "status", agRc.status);

  const FacV2 = await ethers.getContractFactory("AERE402FacilitatorV2");
  const facV2 = await FacV2.deploy(agentV2Addr, SINK_ADDR);
  await facV2.waitForDeployment();
  const facV2Addr = await facV2.getAddress();
  const fRc = await facV2.deploymentTransaction().wait();
  console.log("AERE402FacilitatorV2:", facV2Addr, "tx", fRc.hash, "block", fRc.blockNumber, "status", fRc.status);

  if (facV2Addr.toLowerCase() !== predictedFac.toLowerCase()) throw new Error("CREATE prediction mismatch");
  if (agRc.status !== 1 || fRc.status !== 1) throw new Error("a V2 deploy reverted");
  if ((await ethers.provider.getCode(agentV2Addr)) === "0x") throw new Error("no code at AereAgentV2");
  if ((await ethers.provider.getCode(facV2Addr)) === "0x") throw new Error("no code at FacilitatorV2");

  // cross-wiring + immutables
  const wired = {
    "AereAgentV2.AERE402_FACILITATOR": await agentV2.AERE402_FACILITATOR(),
    "FacilitatorV2.AGENT_REGISTRY": await facV2.AGENT_REGISTRY(),
    "FacilitatorV2.SINK": await facV2.SINK(),
    "FacilitatorV2.PROTOCOL_FEE_BPS": (await facV2.PROTOCOL_FEE_BPS()).toString(),
  };
  console.log("wiring:", JSON.stringify(wired));
  if (wired["AereAgentV2.AERE402_FACILITATOR"].toLowerCase() !== facV2Addr.toLowerCase()) throw new Error("agent->fac wiring wrong");
  if (wired["FacilitatorV2.AGENT_REGISTRY"].toLowerCase() !== agentV2Addr.toLowerCase()) throw new Error("fac->agent wiring wrong");
  if (wired["FacilitatorV2.SINK"].toLowerCase() !== SINK_ADDR.toLowerCase()) throw new Error("SINK wiring wrong");

  // sanity: confirm the live V1 facilitator uses the same SINK (documentation)
  const v1fac = await ethers.getContractAt("AERE402Facilitator", V1_FAC);
  const v1Sink = await v1fac.SINK();
  console.log("live V1 facilitator SINK:", v1Sink, " (matches AereSink:", v1Sink.toLowerCase() === SINK_ADDR.toLowerCase(), ")");

  // ── funding: wrap WAERE + create throwaway signer + two payees ──
  const signerW = ethers.Wallet.createRandom().connect(ethers.provider);
  const payeeA = ethers.Wallet.createRandom().connect(ethers.provider);
  const payeeB = ethers.Wallet.createRandom().connect(ethers.provider);
  console.log("\nsigner:", signerW.address, " payeeA:", payeeA.address, " payeeB:", payeeB.address);

  // fund payee gas (they send settle txs; msg.sender must == payee)
  for (const p of [payeeA, payeeB]) {
    await (await deployer.sendTransaction({ to: p.address, value: ethers.parseEther("0.03") })).wait();
  }
  // wrap enough WAERE for both agents' top-ups
  await (await WAERE.deposit({ value: ethers.parseEther("0.06") })).wait();

  const deadline = (await ethers.provider.getBlock("latest")).timestamp + 3600;
  const token = WAERE_ADDR;

  // ───────────────────── V1 on-chain reproduction ─────────────────────
  console.log("\n== V1 REPRO on the LIVE pair ==");
  const v1agent = await ethers.getContractAt("AereAgent", V1_AGENT);
  const regV1 = await (await v1agent.connect(deployer).registerAgent(signerW.address, ethers.ZeroHash, ethers.ZeroHash, 0, 0, 0, "F13-repro")).wait();
  const v1AgentId = regV1.logs.find(l => l.fragment?.name === "AgentRegistered").args.agentId;
  console.log("registered V1 agentId:", v1AgentId.toString(), " tx", regV1.hash);
  await (await WAERE.approve(V1_AGENT, ethers.parseEther("0.02"))).wait();
  await (await v1agent.topUp(v1AgentId, token, ethers.parseEther("0.02"))).wait();

  // payeeA settles (agentId, nonce=1) -> success
  const v1SigA = await signAuth(signerW, V1_FAC, chainId, { agentId: v1AgentId, token, payee: payeeA.address, amount: AMOUNT, resourceId: ethers.id("A:/gpu"), nonce: 1n, deadline });
  const v1SettleA = await (await v1fac.connect(payeeA).settle(v1AgentId, token, payeeA.address, AMOUNT, ethers.id("A:/gpu"), 1n, deadline, v1SigA)).wait();
  console.log("V1 payeeA settle(nonce=1) tx:", v1SettleA.hash, " status", v1SettleA.status);
  const v1ConsumedA = await v1fac.consumed(v1AgentId, 1n);
  console.log("V1 consumed[agentId][1]:", v1ConsumedA);

  // payeeB settles its OWN (agentId, nonce=1) toward payeeB -> COLLIDES (reverts)
  const v1SigB = await signAuth(signerW, V1_FAC, chainId, { agentId: v1AgentId, token, payee: payeeB.address, amount: AMOUNT, resourceId: ethers.id("B:/api"), nonce: 1n, deadline });
  let v1CollisionRevert;
  try {
    await v1fac.connect(payeeB).settle.staticCall(v1AgentId, token, payeeB.address, AMOUNT, ethers.id("B:/api"), 1n, deadline, v1SigB);
    v1CollisionRevert = "(did not revert!)";
  } catch (e) { v1CollisionRevert = revertOf(e); }
  console.log("V1 payeeB settle(nonce=1) reverted:", v1CollisionRevert);
  if (v1CollisionRevert.includes("did not revert")) throw new Error("V1 collision did NOT reproduce");

  // ───────────────────── V2 on-chain correction ─────────────────────
  console.log("\n== V2 CORRECT on the new pair ==");
  const regV2 = await (await agentV2.connect(deployer).registerAgent(signerW.address, ethers.ZeroHash, ethers.ZeroHash, 0, 0, 0, "F13-fix")).wait();
  const v2AgentId = regV2.logs.find(l => l.fragment?.name === "AgentRegistered").args.agentId;
  console.log("registered V2 agentId:", v2AgentId.toString(), " tx", regV2.hash);
  await (await WAERE.approve(agentV2Addr, ethers.parseEther("0.02"))).wait();
  await (await agentV2.topUp(v2AgentId, token, ethers.parseEther("0.02"))).wait();

  const fee = AMOUNT * 25n / 10_000n;

  // payeeA settles (agentId, payeeA, nonce=1) -> success
  const balABefore = await WAERE.balanceOf(payeeA.address);
  const v2SigA = await signAuth(signerW, facV2Addr, chainId, { agentId: v2AgentId, token, payee: payeeA.address, amount: AMOUNT, resourceId: ethers.id("A:/gpu"), nonce: 1n, deadline });
  const v2SettleA = await (await facV2.connect(payeeA).settle(v2AgentId, token, payeeA.address, AMOUNT, ethers.id("A:/gpu"), 1n, deadline, v2SigA)).wait();
  console.log("V2 payeeA settle(nonce=1) tx:", v2SettleA.hash, " status", v2SettleA.status);

  // payeeB settles its OWN (agentId, payeeB, nonce=1) -> ALSO succeeds (F13 fixed)
  const balBBefore = await WAERE.balanceOf(payeeB.address);
  const v2SigB = await signAuth(signerW, facV2Addr, chainId, { agentId: v2AgentId, token, payee: payeeB.address, amount: AMOUNT, resourceId: ethers.id("B:/api"), nonce: 1n, deadline });
  const v2SettleB = await (await facV2.connect(payeeB).settle(v2AgentId, token, payeeB.address, AMOUNT, ethers.id("B:/api"), 1n, deadline, v2SigB)).wait();
  console.log("V2 payeeB settle(nonce=1) tx:", v2SettleB.hash, " status", v2SettleB.status);
  if (v2SettleA.status !== 1 || v2SettleB.status !== 1) throw new Error("a V2 settle reverted — F13 not fixed");

  const balAAfter = await WAERE.balanceOf(payeeA.address);
  const balBAfter = await WAERE.balanceOf(payeeB.address);
  const paidA = balAAfter - balABefore;
  const paidB = balBAfter - balBBefore;
  console.log("payeeA received:", paidA.toString(), " payeeB received:", paidB.toString(), " (expected each", (AMOUNT - fee).toString(), ")");
  if (paidA !== (AMOUNT - fee) || paidB !== (AMOUNT - fee)) throw new Error("payout mismatch");

  const consA = await facV2.consumed(v2AgentId, payeeA.address, 1n);
  const consB = await facV2.consumed(v2AgentId, payeeB.address, 1n);
  console.log("V2 consumed[agentId][payeeA][1]:", consA, " consumed[agentId][payeeB][1]:", consB);
  if (!consA || !consB) throw new Error("per-payee consumed flags not set");

  // TRUE replay: same (agentId, payeeB, nonce=1) -> still reverts
  let v2ReplayRevert;
  try {
    await facV2.connect(payeeB).settle.staticCall(v2AgentId, token, payeeB.address, AMOUNT, ethers.id("B:/api"), 1n, deadline, v2SigB);
    v2ReplayRevert = "(did not revert!)";
  } catch (e) { v2ReplayRevert = revertOf(e); }
  console.log("V2 true-replay (agentId,payeeB,1) reverted:", v2ReplayRevert);
  if (v2ReplayRevert.includes("did not revert")) throw new Error("true replay was NOT blocked");

  const out = {
    network: "AERE mainnet",
    chainId: Number(chainId),
    finding: "F13",
    findingSummary: "AERE402Facilitator keyed replay as consumed[agentId][nonce] (global per agent). Two providers following the documented per-provider monotonic-nonce convention collided, so a valid settlement reverted NonceAlreadyConsumed (denial of settlement, no theft).",
    fix: "AERE402FacilitatorV2 keys replay per (agentId, payee, nonce). AereAgentV2 (logic-identical to V1) is cross-wired so its immutable AERE402_FACILITATOR == FacilitatorV2 (debit is facilitator-gated).",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    contracts: {
      AereAgentV2: { address: agentV2Addr, deployTx: agRc.hash, deployBlock: agRc.blockNumber, codeBytes: ((await ethers.provider.getCode(agentV2Addr)).length - 2) / 2 },
      AERE402FacilitatorV2: { address: facV2Addr, deployTx: fRc.hash, deployBlock: fRc.blockNumber, codeBytes: ((await ethers.provider.getCode(facV2Addr)).length - 2) / 2 },
    },
    wiring: wired,
    replaces: { AereAgent_v1: V1_AGENT, AERE402Facilitator_v1: V1_FAC, sinkMatchesV1: v1Sink.toLowerCase() === SINK_ADDR.toLowerCase() },
    demoKeys: {
      signer: { address: signerW.address, mnemonic: signerW.mnemonic && signerW.mnemonic.phrase },
      payeeA: { address: payeeA.address, mnemonic: payeeA.mnemonic && payeeA.mnemonic.phrase },
      payeeB: { address: payeeB.address, mnemonic: payeeB.mnemonic && payeeB.mnemonic.phrase },
    },
    demonstration: {
      v1Repro: {
        liveAgent: V1_AGENT, liveFacilitator: V1_FAC, agentId: v1AgentId.toString(),
        registerTx: regV1.hash,
        payeeA_settle_nonce1_tx: v1SettleA.hash,
        consumed_agentId_1: v1ConsumedA,
        payeeB_settle_nonce1_revert: v1CollisionRevert,
        note: "Global per-agent namespace: payeeB's valid (agentId,nonce=1) collides with payeeA's already-consumed nonce.",
      },
      v2Correct: {
        agentId: v2AgentId.toString(),
        registerTx: regV2.hash,
        payeeA_settle_nonce1_tx: v2SettleA.hash,
        payeeB_settle_nonce1_tx: v2SettleB.hash,
        payeeA_received: paidA.toString(),
        payeeB_received: paidB.toString(),
        feePerSettle: fee.toString(),
        consumed_agentId_payeeA_1: consA,
        consumed_agentId_payeeB_1: consB,
        trueReplay_agentId_payeeB_1_revert: v2ReplayRevert,
        note: "Per-(agent,payee,nonce) namespace: both payees settle the same nonce=1; a true replay (same agent+payee+nonce) still reverts NonceAlreadyConsumed.",
      },
    },
    scopeNotes: [
      "No new token. V2 pair is permissionless (no owner), exactly like V1.",
      "V1 pair (AereAgent 0xE963… / AERE402Facilitator 0xbA6e…) stays on-chain; the F13 collision is a liveness bug (no theft), so it is harmless but should not be used. Point SDK/providers at the V2 pair.",
      "The V1 repro left a demo agent + a consumed nonce on the live V1 registry (permissionless, harmless). Throwaway signer/payee keys recorded above hold only dust.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("SUMMARY  AereAgentV2:", agentV2Addr, " AERE402FacilitatorV2:", facV2Addr);
}

main().catch((e) => { console.error(e); process.exit(1); });
