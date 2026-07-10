// Deploy the agentic settlement stack: AereAgent + AERE402Facilitator.
//
// Pattern: pre-compute facilitator address (deployer nonce + 1), deploy
// AereAgent with that address as its immutable facilitator, then deploy
// AERE402Facilitator pointing back at AereAgent. Same dance used by the
// sAERE / WAERE seeding.
//
// Inputs (env):
//   AERE_SINK            — required, address of AereSink (for 25 bps fees)
//
// Run: npx hardhat run scripts/deploy-agentic.js --network aere

const { ethers } = require("hardhat");

async function main() {
  const sink = process.env.AERE_SINK;
  if (!sink) throw new Error("AERE_SINK env required");
  if (!ethers.isAddress(sink)) throw new Error("AERE_SINK not a valid address");

  const [deployer] = await ethers.getSigners();
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const futureFacilitator = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });

  console.log("deployer:               ", deployer.address);
  console.log("sink (immutable):       ", sink);
  console.log("predicted facilitator:  ", futureFacilitator);

  // 1. AereAgent — facilitator address is immutable.
  const Agent = await ethers.getContractFactory("AereAgent");
  const agent = await Agent.deploy(futureFacilitator);
  await agent.waitForDeployment();
  console.log("AereAgent deployed at:  ", await agent.getAddress());

  // 2. AERE402Facilitator — points back at the just-deployed AereAgent.
  const Fac = await ethers.getContractFactory("AERE402Facilitator");
  const fac = await Fac.deploy(await agent.getAddress(), sink);
  await fac.waitForDeployment();
  const facAddr = await fac.getAddress();
  console.log("AERE402Facilitator at:  ", facAddr);

  if (facAddr.toLowerCase() !== futureFacilitator.toLowerCase()) {
    throw new Error(`CREATE address mismatch: predicted ${futureFacilitator} got ${facAddr}`);
  }

  console.log("\n--- VERIFY ---");
  console.log("AereAgent.AERE402_FACILITATOR ==", await agent.AERE402_FACILITATOR());
  console.log("Facilitator.AGENT_REGISTRY    ==", await fac.AGENT_REGISTRY());
  console.log("Facilitator.SINK              ==", await fac.SINK());
  console.log("Facilitator.PROTOCOL_FEE_BPS  ==", await fac.PROTOCOL_FEE_BPS());

  console.log("\nDONE. Update aere-contracts.json with:");
  console.log(JSON.stringify({
    AereAgent: await agent.getAddress(),
    AERE402Facilitator: facAddr,
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
