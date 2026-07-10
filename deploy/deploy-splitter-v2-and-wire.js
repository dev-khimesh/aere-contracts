// Deploy AereCoinbaseSplitterV2 and wire it to:
//   - existing AereFeeBurnVault          (burn bucket destination)
//   - existing WAERE                     (deposit shim for sink bucket)
//   - existing AereSink (Week-1 deploy)  (proposed as sink via timelock)
//
// Sequence after this script runs:
//   1. SplitterV2 deployed with default bps 3750/1500/4750.
//   2. Ownership transferred to Foundation.
//   3. proposeSink(AereSink_addr) emitted — 7-day timelock starts.
//   4. After 7 days, Foundation calls acceptSink() (manual tx).
//   5. Once accepted, off-chain forwarder daemons on each validator host
//      switch their target address from SplitterV1 to SplitterV2.
//
// V1 is NOT decommissioned by this script. It stays in place; after the
// migration window the Foundation will eventually setBurnBps(0) on V1
// to make it a no-op and gracefully retire it.
//
// Usage:
//   npx hardhat run deploy/deploy-splitter-v2-and-wire.js --network aereMainnet

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

const FOUNDATION   = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const BURN_VAULT   = "0x696afDF4f814e6Fd6aa45CE14C498ed9375fB2c6";
const WAERE        = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();

  console.log("======================================================================");
  console.log("AERE — AereCoinbaseSplitterV2 deploy + sink wire");
  console.log("======================================================================");
  console.log("Network chainId:", net.chainId.toString());
  console.log("Deployer:       ", deployer.address);
  if (net.chainId !== 2800n) throw new Error("Wrong chain — expected 2800 (AERE mainnet).");

  // Read AereSink address from prior deploy record.
  const recordPath = path.join(__dirname, "..", "deployments", "saere-sink", `chain-${net.chainId}-deploy.json`);
  if (!fs.existsSync(recordPath)) {
    throw new Error(`Run deploy-saere-sink-stack.js first; missing ${recordPath}`);
  }
  const prior = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  const AERE_SINK = prior.addresses.AereSink;
  console.log("Existing WAERE:           ", WAERE);
  console.log("Existing AereFeeBurnVault:", BURN_VAULT);
  console.log("Existing AereSink:        ", AERE_SINK);

  process.stdout.write("\nDeploying AereCoinbaseSplitterV2 ............... ");
  const SplitterV2 = await ethers.getContractFactory("AereCoinbaseSplitterV2");
  const splitter = await SplitterV2.deploy(BURN_VAULT, WAERE);
  await splitter.waitForDeployment();
  const splitterAddr = await splitter.getAddress();
  console.log(splitterAddr);

  // Verify defaults.
  if ((await splitter.burnBps()) !== 3750n) throw new Error("burnBps mismatch");
  if ((await splitter.sinkBps()) !== 1500n) throw new Error("sinkBps mismatch");
  if ((await splitter.WAERE_ADDR()).toLowerCase() !== WAERE.toLowerCase()) throw new Error("WAERE mismatch");
  if ((await splitter.burnVault()).toLowerCase() !== BURN_VAULT.toLowerCase()) throw new Error("burnVault mismatch");

  process.stdout.write("Transferring ownership to Foundation ............ ");
  const ownTx = await splitter.transferOwnership(FOUNDATION);
  await ownTx.wait();
  console.log("ok");

  // Notice — proposeSink + acceptSink must be called BY THE FOUNDATION
  // (i.e., by the Ledger-signed multisig). We can't do it from the
  // deployer key after transferOwnership. So we just print the calldata
  // for the Foundation to execute.
  const ifaceCalldata = SplitterV2.interface.encodeFunctionData("proposeSink", [AERE_SINK]);
  console.log("\n----------------------------------------------------------------------");
  console.log("FOUNDATION MUST EXECUTE NEXT:");
  console.log("----------------------------------------------------------------------");
  console.log(`  to:    ${splitterAddr}`);
  console.log(`  data:  ${ifaceCalldata}`);
  console.log(`  via:   Ledger #1 (Foundation deployer key)`);
  console.log(`  what:  proposeSink(${AERE_SINK})  — starts the 7-day timelock`);
  console.log("\n  After 7 days, Foundation calls acceptSink() on the same address.");
  console.log("----------------------------------------------------------------------");

  const out = {
    chainId: 2800,
    deployer: deployer.address,
    foundation: FOUNDATION,
    blockNumber: await ethers.provider.getBlockNumber(),
    timestamp: Math.floor(Date.now() / 1000),
    addresses: {
      AereCoinbaseSplitterV2: splitterAddr,
      AereCoinbaseSplitterV1_existing: "TO_BE_RETIRED_AFTER_MIGRATION",
      AereFeeBurnVault_existing: BURN_VAULT,
      WAERE_existing: WAERE,
      AereSink_pending: AERE_SINK,
    },
    defaults: {
      burnBps: 3750,
      sinkBps: 1500,
      rebateBpsDerived: 4750,
      SINK_CHANGE_TIMELOCK_SECONDS: 7 * 24 * 3600,
      MAX_BURN_BPS: 5000,
      MAX_SINK_BPS: 3000,
    },
    nextFoundationTxs: [
      { step: 1, when: "now",       to: splitterAddr, fn: "proposeSink(address)", args: [AERE_SINK] },
      { step: 2, when: "+7 days",   to: splitterAddr, fn: "acceptSink()",         args: [] },
      { step: 3, when: "post-accept", action: "Switch validator forwarders from V1 to V2 (off-chain config)." },
      { step: 4, when: "post-migration", to: "AereCoinbaseSplitterV1", fn: "setBurnBps(uint256)", args: [0] },
    ],
  };

  const outDir = path.join(__dirname, "..", "deployments", "splitter-v2");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `chain-${net.chainId}-deploy.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nDeployment record: ${outPath}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
