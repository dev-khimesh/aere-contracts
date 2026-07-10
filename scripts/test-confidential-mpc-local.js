// test-confidential-mpc-local.js
//
// Local (in-process hardhat network) integration test of the whole confidential
// compute path, BEFORE touching chain 2800:
//   * run the real BGW MPC engine on private inputs (quadratic voting circuit),
//   * cross-check its output against the plaintext oracle,
//   * have a t-of-n committee EIP-712 sign the result via lib/session.js,
//   * confirm the off-chain EIP-712 digest equals the contract's digestFor,
//   * submitSession with a valid quorum          => ACCEPT (recorded),
//   * submitSession with quorum-1 signatures      => REJECT ("insufficient signatures"),
//   * submitSession with a forged non-committee sig => REJECT ("signer not committee").
//
// Run:  npx hardhat run scripts/test-confidential-mpc-local.js
// (uses the built-in hardhat network + its funded signer; no external chain)

const path = require("path");
const { ethers } = require("hardhat");

const MPCLIB = path.join(__dirname, "..", "..", "foundation-ops", "mpc-committee", "lib");
const mpc = require(path.join(MPCLIB, "mpc"));
const session = require(path.join(MPCLIB, "session"));

function sortByAddr(items) {
  return items.slice().sort((a, b) => (a.addr.toLowerCase() < b.addr.toLowerCase() ? -1 : 1));
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = Number(net.chainId);
  console.log("chainId:", chainId, "deployer:", deployer.address);

  // deploy
  const F = await ethers.getContractFactory("AereConfidentialCompute");
  const c = await F.deploy();
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log("deployed AereConfidentialCompute at", addr);

  // committee config: t-of-n = 3-of-5 (d=2, tolerates 2 colluding nodes)
  const t = 3, n = 5;
  const committee = [];
  for (let i = 0; i < n; i++) committee.push(ethers.Wallet.createRandom());
  const members = committee.map((w) => ({ wallet: w, addr: w.address }));
  await (await c.registerCommittee(members.map((m) => m.addr))).wait();
  await (await c.setSignatureThreshold(t)).wait();
  console.log(`registered ${n} committee members, quorum threshold = ${t}`);

  // run the real MPC on private votes
  const votes = [5n, 3n, 8n, 2n, 6n, 4n]; // private inputs
  const circuit = mpc.buildQuadraticVoting(votes.length);
  const params = { d: t - 1, n };
  const inputShares = mpc.shareInputs(circuit, params, votes);
  const { outputs } = mpc.evaluateInMemory(circuit, params, inputShares);
  const oracle = mpc.evalPlaintext(circuit, votes);
  console.log("MPC outputs [sum, sumsq]:", outputs.map(String), "oracle:", oracle.map(String));
  if (outputs[0] !== oracle[0] || outputs[1] !== oracle[1]) throw new Error("MPC != oracle");

  const cid = session.circuitId(circuit);
  const sessionId = 1n;

  // off-chain digest must equal on-chain digestFor
  const offDigest = session.digest(chainId, addr, sessionId, cid, outputs);
  const onDigest = await c.digestFor(sessionId, cid, outputs);
  console.log("digest match:", offDigest === onDigest, offDigest);
  if (offDigest !== onDigest) throw new Error("EIP-712 digest mismatch off-chain vs on-chain");

  // committee signs
  const signed = [];
  for (const m of members) {
    const sig = await session.sign(m.wallet, chainId, addr, sessionId, cid, outputs);
    signed.push({ addr: m.addr, sig });
  }

  // ACCEPT: t valid signatures (sorted ascending by signer)
  const quorum = sortByAddr(signed).slice(0, t);
  await (await c.submitSession(sessionId, cid, outputs, quorum.map((s) => s.sig))).wait();
  const finalized = await c.isFinalized(sessionId);
  const stored = await c.getOutputs(sessionId);
  console.log("ACCEPT: finalized =", finalized, "storedOutputs =", stored.map(String));
  if (!finalized) throw new Error("valid quorum was not accepted");
  if (stored[0] !== outputs[0] || stored[1] !== outputs[1]) throw new Error("stored outputs wrong");

  // REJECT: quorum-1 signatures (below threshold), fresh sessionId
  let insufficientRejected = false, insufficientReason = "";
  try {
    await c.submitSession.staticCall(2n, cid, outputs, sortByAddr(signed).slice(0, t - 1).map((s) => s.sig));
  } catch (e) {
    insufficientRejected = true;
    insufficientReason = (e.shortMessage || e.message || "").slice(0, 80);
  }
  console.log(`REJECT insufficient (${t - 1} sigs):`, insufficientRejected, insufficientReason);
  if (!insufficientRejected) throw new Error("below-quorum submission was NOT rejected");

  // REJECT: t signatures but one is a forged non-committee signer
  const forger = ethers.Wallet.createRandom();
  const forgedSig = await session.sign(forger, chainId, addr, 3n, cid, outputs);
  const withForged = sortByAddr(
    sortByAddr(signed).slice(0, t - 1).concat([{ addr: forger.address, sig: forgedSig }])
  );
  let forgedRejected = false, forgedReason = "";
  try {
    await c.submitSession.staticCall(3n, cid, outputs, withForged.map((s) => s.sig));
  } catch (e) {
    forgedRejected = true;
    forgedReason = (e.shortMessage || e.message || "").slice(0, 80);
  }
  console.log("REJECT forged non-committee sig:", forgedRejected, forgedReason);
  if (!forgedRejected) throw new Error("forged non-committee signature was NOT rejected");

  console.log("\nLOCAL INTEGRATION TEST PASSED (accept valid quorum, reject insufficient, reject forged)");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
