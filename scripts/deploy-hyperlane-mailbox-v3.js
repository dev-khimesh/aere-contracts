// deploy-hyperlane-mailbox-v3.js
//
// Deploys + configures + PROVES the fix for the quoteDispatch gap in AERE's
// Hyperlane core on chain 2800.
//
// Root cause (diagnosed on-chain 2026-07-10, read-only):
//   - AereMessenger 0xe54c2329f0786CFE3420c566B646148D25477325 has NO
//     quoteDispatch(uint32,bytes32,bytes) function (selector 0x9c42bd18 absent
//     from runtime bytecode) -> every call reverts with empty data. Not
//     upgradeable, so unfixable by configuration.
//   - AereIGP 0x61B48615F490A23945988c92835eF35fdD86E837 has zero destination
//     gas configs (all domains gasOverhead=0, gasPriceQuoteAere=0) -> quote 0.
//   - Both owned by Foundation multisig 0x0243A4f4..., so no deployer-side
//     config was possible anyway.
//
// This script:
//   1. Deploys AereIGPV3 (beneficiary = Foundation).
//   2. Deploys AereMailboxV3 (domain 2800), defaultHook -> AereIGPV3.
//   3. Bootstraps the validator set with the deployer (Foundation rotates).
//   4. Sets documented destination gas configs for 7 domains.
//   5. PROOF A: eth_call quoteDispatch -> asserts sane NONZERO quote.
//   6. PROOF B: ONE real dispatch paying msg.value == quote; asserts the
//      receipt contains Dispatch + DispatchId (mailbox) + GasPayment (IGP).
//   7. Transfers ownership of both contracts to the Foundation multisig
//      (repo convention). Future gas repricing = Foundation queue.
//   8. Writes deployments/hyperlane-mailbox-v3.json.
//
// Run (from the contracts directory):
//   nice -n 15 npx hardhat run scripts/deploy-hyperlane-mailbox-v3.js --network aere
//
// Requires PRIVATE_KEY in .env (deployer 0xbeB33D20dFBBD49eC7AC1F617667f1f02dfd6465).
// Cost: 2 deploys + 4 config txs + 1 proof dispatch (~0.006 AERE fee) + 2
// ownership transfers. Everything fits far below the 16,777,216 per-tx cap.

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const AERE_DOMAIN = 2800;

// Documented placeholder pricing (owner-tunable later by Foundation):
//   fee = (gasOverhead + gasLimit) * gasPriceAereWei, default gasLimit 50k
//   (same DEFAULT_GAS_USAGE as Hyperlane's InterchainGasPaymaster).
// gasOverhead follows Hyperlane convention: destination-side mailbox process +
// multisig ISM verification, ~100-150k on most EVM chains.
// gasPriceAereWei folds destination gas price and the destination-token/AERE
// exchange rate into one owner-set number until a cross-chain oracle is wired.
const GAS_CONFIGS = [
  { name: "ethereum", domain: 1, gasOverhead: 150000n, gasPriceAereWei: 30n * 10n ** 9n }, // -> 0.006 AERE
  { name: "optimism", domain: 10, gasOverhead: 100000n, gasPriceAereWei: 2n * 10n ** 9n }, // -> 0.0003
  { name: "bsc", domain: 56, gasOverhead: 100000n, gasPriceAereWei: 5n * 10n ** 9n }, // -> 0.00075
  { name: "polygon", domain: 137, gasOverhead: 100000n, gasPriceAereWei: 40n * 10n ** 9n }, // -> 0.006
  { name: "base", domain: 8453, gasOverhead: 100000n, gasPriceAereWei: 2n * 10n ** 9n }, // -> 0.0003
  { name: "arbitrum", domain: 42161, gasOverhead: 200000n, gasPriceAereWei: 1n * 10n ** 9n }, // -> 0.00025
  { name: "sepolia", domain: 11155111, gasOverhead: 150000n, gasPriceAereWei: 10n * 10n ** 9n }, // -> 0.002
];

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 2800n) throw new Error("Wrong chain, expected 2800");
  const bal = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(bal), "AERE");
  if (bal < ethers.parseEther("0.1")) throw new Error("Deployer balance too low (< 0.1 AERE)");

  // 1. AereIGPV3
  process.stdout.write("Deploying AereIGPV3... ");
  const igp = await (await ethers.getContractFactory("AereIGPV3")).deploy(FOUNDATION);
  await igp.waitForDeployment();
  const igpAddr = await igp.getAddress();
  console.log(igpAddr);

  // 2. AereMailboxV3
  process.stdout.write("Deploying AereMailboxV3... ");
  const mailbox = await (await ethers.getContractFactory("AereMailboxV3")).deploy(AERE_DOMAIN);
  await mailbox.waitForDeployment();
  const mailboxAddr = await mailbox.getAddress();
  console.log(mailboxAddr);

  // 3. Wire hook + bootstrap validator.
  let tx = await mailbox.setDefaultHook(igpAddr);
  await tx.wait();
  console.log("  defaultHook -> AereIGPV3");
  tx = await mailbox.addValidator(deployer.address);
  await tx.wait();
  console.log("  bootstrap validator: deployer (Foundation rotates)");

  // 4. Destination gas configs.
  tx = await igp.setDestinationGasConfigs(
    GAS_CONFIGS.map((c) => ({
      remoteDomain: c.domain,
      config: { gasOverhead: c.gasOverhead, gasPriceAereWei: c.gasPriceAereWei },
    }))
  );
  await tx.wait();
  console.log("  gas configs set for:", GAS_CONFIGS.map((c) => `${c.name}(${c.domain})`).join(", "));

  // 5. PROOF A: quoteDispatch returns a sane nonzero quote (this is the exact
  //    call that reverts with empty data on the old AereMessenger).
  const recipient = ethers.zeroPadValue(deployer.address, 32);
  const body = ethers.toUtf8Bytes("AERE quoteDispatch fix proof 2026-07");
  const quote = await mailbox["quoteDispatch(uint32,bytes32,bytes)"](1, recipient, body);
  console.log("\nPROOF A quoteDispatch(1, deployer, body) =", ethers.formatEther(quote), "AERE");
  const expected = (150000n + 50000n) * 30n * 10n ** 9n;
  if (quote !== expected) throw new Error(`quote mismatch: got ${quote}, expected ${expected}`);
  if (quote === 0n) throw new Error("quote is zero");

  // 6. PROOF B: one real dispatch paying msg.value == quote.
  tx = await mailbox["dispatch(uint32,bytes32,bytes)"](1, recipient, body, { value: quote });
  const rc = await tx.wait();
  console.log("PROOF B dispatch tx:", rc.hash, "block", rc.blockNumber);

  const mailboxIface = mailbox.interface;
  const igpIface = igp.interface;
  let sawDispatch = false, sawDispatchId = false, sawGasPayment = false, messageId = null;
  for (const log of rc.logs) {
    if (log.address.toLowerCase() === mailboxAddr.toLowerCase()) {
      const parsed = mailboxIface.parseLog(log);
      if (parsed?.name === "Dispatch") sawDispatch = true;
      if (parsed?.name === "DispatchId") { sawDispatchId = true; messageId = parsed.args[0]; }
    }
    if (log.address.toLowerCase() === igpAddr.toLowerCase()) {
      const parsed = igpIface.parseLog(log);
      if (parsed?.name === "GasPayment") {
        sawGasPayment = true;
        console.log("  GasPayment: messageId", parsed.args[0], "domain", parsed.args[1].toString(),
          "gas", parsed.args[2].toString(), "payment", ethers.formatEther(parsed.args[3]), "AERE");
      }
    }
  }
  if (!sawDispatch || !sawDispatchId || !sawGasPayment) {
    throw new Error(`missing events: Dispatch=${sawDispatch} DispatchId=${sawDispatchId} GasPayment=${sawGasPayment}`);
  }
  const igpBal = await ethers.provider.getBalance(igpAddr);
  console.log("  IGP balance after dispatch:", ethers.formatEther(igpBal), "AERE (claimable by Foundation)");

  // 7. Ownership -> Foundation (config is already in place; quoting keeps
  //    working regardless of owner).
  tx = await mailbox.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  AereMailboxV3 owner -> Foundation");
  tx = await igp.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  AereIGPV3 owner -> Foundation");

  // 8. Record.
  const out = {
    AereMailboxV3: mailboxAddr,
    AereIGPV3: igpAddr,
    localDomain: AERE_DOMAIN,
    defaultHook: igpAddr,
    requiredHook: ethers.ZeroAddress,
    bootstrapValidator: deployer.address,
    threshold: 1,
    beneficiary: FOUNDATION,
    owner: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    gasConfigs: GAS_CONFIGS.map((c) => ({
      name: c.name,
      domain: c.domain,
      gasOverhead: c.gasOverhead.toString(),
      gasPriceAereWei: c.gasPriceAereWei.toString(),
      quoteAtDefaultGas: ethers.formatEther((c.gasOverhead + 50000n) * c.gasPriceAereWei) + " AERE",
    })),
    proof: {
      quoteDispatchEthereum: quote.toString(),
      dispatchTx: rc.hash,
      dispatchBlock: rc.blockNumber,
      messageId,
      events: ["Dispatch", "DispatchId", "GasPayment"],
    },
    replaces: {
      AereMessenger: "0xe54c2329f0786CFE3420c566B646148D25477325 (no quoteDispatch selector, Foundation-owned, kept live)",
      AereIGP: "0x61B48615F490A23945988c92835eF35fdD86E837 (unconfigured, Foundation-owned; repair calldata in scripts/hyperlane-v3-foundation-calldata.js)",
    },
    nextSteps: [
      "Foundation rotates validator set on AereMailboxV3 (addValidator/removeValidator/setThreshold)",
      "OPTIONAL: Foundation executes configure() calldata on OLD AereIGP to repair quoteGasPayment of the legacy stack (see scripts/hyperlane-v3-foundation-calldata.js)",
      "Point new Warp Route / intent integrations at AereMailboxV3 (quoteDispatch works here)",
      "Update sdk-js addresses.ts + docs with AereMailboxV3 + AereIGPV3 (separate change)",
    ],
  };
  const outPath = path.join(__dirname, "..", "deployments", "hyperlane-mailbox-v3.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log("\nWrote", outPath);
}

main().catch((e) => { console.error(e); process.exit(1); });
