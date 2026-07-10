// Deploy the AERE modular smart account stack (ERC-7579-style) on chain 2800.
//
// Deploys:
//   1. AereModularAccountFactory (bound to the LIVE AereEntryPointV2)
//   2. AereSessionKeyValidator   (singleton validator module, type 1)
//   3. AereSocialRecoveryModule  (singleton executor module, type 2)
//   4. AerePingCounter           (harmless live proof target)
//
// Run (server): npx hardhat run deploy/deploy-modular-account.js --network aere
// Writes: deployments/modular-account.json

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const LIVE_ENTRY_POINT = "0x8D6f40598d552fF0Cb358b6012cF4227B86aF770";

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const net = await hre.ethers.provider.getNetwork();
  console.log(`chainId=${net.chainId}  deployer=${deployer.address}`);
  console.log(`balance: ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(deployer.address))} AERE\n`);

  const epCode = await hre.ethers.provider.getCode(LIVE_ENTRY_POINT);
  if (epCode === "0x") throw new Error(`No code at EntryPointV2 ${LIVE_ENTRY_POINT} - wrong network?`);

  console.log("=== AereModularAccountFactory ===");
  const Factory = await hre.ethers.getContractFactory("AereModularAccountFactory");
  const factory = await Factory.deploy(LIVE_ENTRY_POINT);
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();
  console.log(`addr:              ${factoryAddr}`);
  console.log(`defaultEntryPoint: ${await factory.defaultEntryPoint()}`);
  const initHash = await factory.ACCOUNT_INIT_CODE_HASH();
  console.log(`account init hash: ${initHash}\n`);

  console.log("=== AereSessionKeyValidator ===");
  const Validator = await hre.ethers.getContractFactory("AereSessionKeyValidator");
  const validator = await Validator.deploy();
  await validator.waitForDeployment();
  const validatorAddr = await validator.getAddress();
  console.log(`addr: ${validatorAddr}\n`);

  console.log("=== AereSocialRecoveryModule ===");
  const Recovery = await hre.ethers.getContractFactory("AereSocialRecoveryModule");
  const recovery = await Recovery.deploy();
  await recovery.waitForDeployment();
  const recoveryAddr = await recovery.getAddress();
  console.log(`addr: ${recoveryAddr}  RECOVERY_DELAY: ${await recovery.RECOVERY_DELAY()}s\n`);

  console.log("=== AerePingCounter (proof target) ===");
  const Ping = await hre.ethers.getContractFactory("AerePingCounter");
  const ping = await Ping.deploy();
  await ping.waitForDeployment();
  const pingAddr = await ping.getAddress();
  console.log(`addr: ${pingAddr}\n`);

  const out = {
    chainId: Number(net.chainId),
    deployedAt: new Date().toISOString(),
    block: await hre.ethers.provider.getBlockNumber(),
    deployer: deployer.address,
    aereEntryPointV2: LIVE_ENTRY_POINT,
    aereModularAccountFactory: factoryAddr,
    aereSessionKeyValidator: validatorAddr,
    aereSocialRecoveryModule: recoveryAddr,
    aerePingCounter: pingAddr,
    accountInitCodeHash: initHash,
    notes: "ERC-7579-style modular account stack. Routing: signature prefix byte 0x00 = root ECDSA fallback, 0x01 || validator(20) || payload = validator module. Module types: 1 validator, 2 executor. Recovery timelock 48h.",
  };
  const outPath = path.join(__dirname, "..", "deployments", "modular-account.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
