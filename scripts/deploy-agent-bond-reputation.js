// Deploy AereAgentBond + AereAIReputation.
//
// Inputs (env):
//   AERE_TOKEN        — required, AERE token (WAERE or native-wrapper)
//   AERE_SINK         — required, AereSink address (for slashed forward)
//   ORACLES_CSV       — required, slashing oracle addresses (Phase 1: Foundation)
//   ATTESTORS_CSV     — required, reputation attestor addresses

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

function csv(name) {
  return (process.env[name] || "").split(",").map(s => s.trim()).filter(Boolean);
}

async function main() {
  const aere = process.env.AERE_TOKEN;
  const sink = process.env.AERE_SINK;
  const oracles = csv("ORACLES_CSV");
  const attestors = csv("ATTESTORS_CSV");

  if (!ethers.isAddress(aere))  throw new Error("AERE_TOKEN bad");
  if (!ethers.isAddress(sink))  throw new Error("AERE_SINK bad");
  if (oracles.length === 0)     throw new Error("ORACLES_CSV must have ≥1");
  if (attestors.length === 0)   throw new Error("ATTESTORS_CSV must have ≥1");
  for (const a of oracles)   if (!ethers.isAddress(a)) throw new Error(`ORACLES bad: ${a}`);
  for (const a of attestors) if (!ethers.isAddress(a)) throw new Error(`ATTESTORS bad: ${a}`);

  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId  :", net.chainId.toString());
  console.log("deployer :", deployer.address);
  console.log("aere     :", aere);
  console.log("sink     :", sink);
  console.log("oracles  :", oracles.join(", "));
  console.log("attestors:", attestors.join(", "));

  const B = await ethers.getContractFactory("AereAgentBond");
  const bond = await B.deploy(aere, sink, oracles);
  await bond.waitForDeployment();
  const bondAddr = await bond.getAddress();
  console.log("AereAgentBond     :", bondAddr);

  const R = await ethers.getContractFactory("AereAIReputation");
  const rep = await R.deploy(bondAddr, attestors);
  await rep.waitForDeployment();
  const repAddr = await rep.getAddress();
  console.log("AereAIReputation  :", repAddr);

  const out = {
    contracts: { AereAgentBond: bondAddr, AereAIReputation: repAddr },
    chainId: net.chainId.toString(),
    aere, sink, oracles, attestors,
    constants: { WITHDRAWAL_COOLDOWN_SECONDS: 7 * 24 * 3600, MAX_SCORE: 10000, SLASH_UNIT: "1e18" },
    deployedAt: new Date().toISOString(),
    operatorNotes: [
      "Slashed AERE goes IRREVERSIBLY to AereSink (which burns + buybacks). No recovery.",
      "WITHDRAWAL_COOLDOWN is 7 days immutable. Operators cannot dodge a slash after misbehaviour observed.",
      "Reputation score formula: positiveCount*10 - 10*slashed/1e18 - 20*disputeCount, clamped [0, 10_000].",
      "Apps using bond should reject bondless agents: e.g. AERE402 facilitator requires bond.isBonded(op, agentId, MIN_BOND_BPS_OF_SETTLEMENT).",
    ],
  };

  const outDir = path.resolve(__dirname, "../deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `agent-bond-reputation-${net.chainId}.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log("manifest :", outPath);
}

main().catch((e) => { console.error(e); process.exit(1); });
