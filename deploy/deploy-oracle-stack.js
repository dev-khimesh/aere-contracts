// Deploy Tier-1.6 oracle stack:
//   AerePyth          — Pyth-IPyth-compatible pull oracle (publisher-signed updates)
//   AereOracleAdapter — Unified read interface routing Pyth → legacy AereOracle fallback
//
// Bootstrap publisher: existing oracle-reporter burner key. Foundation will
// add additional publishers and raise threshold to 2-of-3 once a second
// reporter container is provisioned.

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION    = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const LEGACY_ORACLE = "0xf0A13823A4bFa86358Fe30aaf1f44A36AcbCf399"; // AereOracle (multi-reporter median)
const BOOTSTRAP_PUB = "0xbeB33D20dFBBD49eC7AC1F617667f1f02dfd6465"; // existing oracle-reporter address

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  // 1. AerePyth
  process.stdout.write("Deploying AerePyth... ");
  const P = await (await ethers.getContractFactory("AerePyth")).deploy();
  await P.waitForDeployment();
  const pAddr = await P.getAddress();
  console.log(pAddr);

  // 2. Bootstrap publisher
  let tx = await P.addPublisher(BOOTSTRAP_PUB); await tx.wait();
  console.log("  bootstrap publisher added:", BOOTSTRAP_PUB);

  // 3. AereOracleAdapter — points at legacy AereOracle and the new AerePyth.
  process.stdout.write("Deploying AereOracleAdapter... ");
  const A = await (await ethers.getContractFactory("AereOracleAdapter")).deploy(LEGACY_ORACLE, pAddr);
  await A.waitForDeployment();
  const aAddr = await A.getAddress();
  console.log(aAddr);

  // 4. Transfer ownership to Foundation.
  tx = await P.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  AerePyth owner -> Foundation");
  tx = await A.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  AereOracleAdapter owner -> Foundation");

  const out = {
    AerePyth: pAddr,
    AereOracleAdapter: aAddr,
    legacyOracle: LEGACY_ORACLE,
    bootstrapPublisher: BOOTSTRAP_PUB,
    threshold: 1,
    foundation: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    nextSteps: [
      "Foundation adds additional publishers and raises threshold (recommended: 2-of-3 or 3-of-5)",
      "Existing oracle-reporter container updated to push to AerePyth.updatePriceFeeds()",
      "Open PR to pyth-network/pyth-crosschain to register AERE chain 2800",
      "Once canonical Pyth Network onboards AERE, Foundation calls AereOracleAdapter.setPyth(canonicalPyth)",
      "Foundation registers Pyth feed IDs via AereOracleAdapter.registerPythFeed(symbol, pythFeedId)",
      "dApps switch from AereOracle direct to AereOracleAdapter — same interface, better source"
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/oracle-stack.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/oracle-stack.json");
}

main().catch((e) => { console.error(e); process.exit(1); });
