// Deploy AereDeathSwitch — shared circuit breaker for AERE bridges + DEX.
//
// Inputs (env):
//   FOUNDATION       — required, Foundation Ledger address (arm authority).
//   CONDITIONS_CSV   — optional, comma-separated list of IDeathSwitchCondition
//                      contract addresses. If omitted, deploys a MANUAL-ONLY
//                      switch (Foundation-arm only, no permissionless trip).
//
// Run: npx hardhat run scripts/deploy-death-switch.js --network aere
//
// IMPORTANT before deploy:
//   - Each address in CONDITIONS_CSV MUST already implement
//     IDeathSwitchCondition (bucket() + label() + isBreached()) — they are
//     locked in the constructor and cannot be added later.
//   - The 7-day rearm timelock is a compile-time constant. The Foundation
//     cannot shorten it. This is intentional: the public has 7 days to
//     scrutinise the rearm reason before Foundation resumes ops.

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

async function main() {
  const foundation = process.env.FOUNDATION;
  if (!foundation) throw new Error("FOUNDATION env required");
  if (!ethers.isAddress(foundation)) throw new Error("FOUNDATION not a valid address");

  const conditions = (process.env.CONDITIONS_CSV || "")
    .split(",").map(s => s.trim()).filter(Boolean);

  for (const c of conditions) {
    if (!ethers.isAddress(c)) throw new Error(`Bad CONDITIONS_CSV entry: ${c}`);
  }

  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("network chainId :", net.chainId.toString());
  console.log("deployer        :", deployer.address);
  console.log("foundation      :", foundation);
  console.log("conditions      :", conditions.length === 0 ? "(manual-only)" : conditions.join(", "));

  const F = await ethers.getContractFactory("AereDeathSwitch");
  const ds = await F.deploy(foundation, conditions);
  await ds.waitForDeployment();
  const addr = await ds.getAddress();

  // sanity
  const onchainFoundation = await ds.FOUNDATION();
  if (onchainFoundation.toLowerCase() !== foundation.toLowerCase()) {
    throw new Error(`FOUNDATION mismatch on-chain`);
  }
  const onchainLen = await ds.conditionsLength();
  if (onchainLen !== BigInt(conditions.length)) {
    throw new Error(`conditions length mismatch: on-chain ${onchainLen} != arg ${conditions.length}`);
  }

  const buckets = [];
  for (let i = 0; i < conditions.length; i++) {
    const [, b] = await ds.conditionAt(i);
    buckets.push(b);
    console.log(`  condition ${i}  bucket=${b}`);
  }

  console.log("\n--- DEPLOYED ---");
  console.log("AereDeathSwitch :", addr);
  console.log("REARM_TIMELOCK  : 7 days (immutable)");
  console.log("isTripped       :", await ds.isTripped());

  const out = {
    contract: "AereDeathSwitch",
    address: addr,
    chainId: net.chainId.toString(),
    foundation,
    rearmTimelockSeconds: 7 * 24 * 3600,
    conditions: conditions.map((c, i) => ({ index: i, address: c, bucket: buckets[i] })),
    deployedAt: new Date().toISOString(),
    selectors: {
      armForDeclaredEmergency: "keccak256('armForDeclaredEmergency(string)')[:10]",
      permissionlessTrip:      "keccak256('permissionlessTrip(uint256)')[:10]",
      requestRearm:            "keccak256('requestRearm(bytes32)')[:10]",
      finalizeRearm:           "keccak256('finalizeRearm()')[:10]",
      cancelRearmRequest:      "keccak256('cancelRearmRequest()')[:10]",
    },
    operatorNotes: [
      "Foundation arm requires Ledger-signed tx — no relayed arm.",
      "Permissionless trip pays its own gas; no reward — being a Citizen is the reward.",
      "All write fns on opted-in contracts MUST read isTripped() / isBucketTripped(bucket) and revert.",
      "View / read-only fns MUST continue to work while tripped — dashboards stay informative during incidents.",
    ],
  };

  const outDir = path.resolve(__dirname, "../deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `death-switch-${net.chainId}.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log("manifest        :", outPath);
}

main().catch((e) => { console.error(e); process.exit(1); });
