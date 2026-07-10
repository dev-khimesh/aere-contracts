// Resume deploy of the AERE modular account stack: the factory and session
// validator were already deployed and confirmed; this deploys only
// AereSocialRecoveryModule and AerePingCounter with explicit nonces, then
// writes the complete deployments/modular-account.json.
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const LIVE_ENTRY_POINT = "0x8D6f40598d552fF0Cb358b6012cF4227B86aF770";
const FACTORY = "0xE3f45Ed4a81f982fF25ad172A72456a1833a440E";
const VALIDATOR = "0x6e03A3D7A4c90d6f8dD6F0BA1F6e8aB1F8990D26";

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const provider = hre.ethers.provider;
  const net = await provider.getNetwork();
  console.log(`chainId=${net.chainId}  deployer=${deployer.address}`);

  // Sanity: verify the already-deployed pieces are what we think they are.
  const factory = await hre.ethers.getContractAt("AereModularAccountFactory", FACTORY);
  const epFromFactory = await factory.defaultEntryPoint();
  if (epFromFactory.toLowerCase() !== LIVE_ENTRY_POINT.toLowerCase()) {
    throw new Error(`factory defaultEntryPoint mismatch: ${epFromFactory}`);
  }
  const initHash = await factory.ACCOUNT_INIT_CODE_HASH();
  if ((await provider.getCode(VALIDATOR)) === "0x") throw new Error("no code at validator");
  console.log(`factory OK, entryPoint ${epFromFactory}, initHash ${initHash}`);

  let nonce = await provider.getTransactionCount(deployer.address, "pending");
  console.log(`starting nonce: ${nonce}`);

  console.log("=== AereSocialRecoveryModule ===");
  const Recovery = await hre.ethers.getContractFactory("AereSocialRecoveryModule");
  const recovery = await Recovery.deploy({ nonce: nonce++ });
  await recovery.waitForDeployment();
  const recoveryAddr = await recovery.getAddress();
  console.log(`addr: ${recoveryAddr}  RECOVERY_DELAY: ${await recovery.RECOVERY_DELAY()}s`);

  console.log("=== AerePingCounter (proof target) ===");
  const Ping = await hre.ethers.getContractFactory("AerePingCounter");
  const ping = await Ping.deploy({ nonce: nonce++ });
  await ping.waitForDeployment();
  const pingAddr = await ping.getAddress();
  console.log(`addr: ${pingAddr}`);

  const out = {
    chainId: Number(net.chainId),
    deployedAt: new Date().toISOString(),
    block: await provider.getBlockNumber(),
    deployer: deployer.address,
    aereEntryPointV2: LIVE_ENTRY_POINT,
    aereModularAccountFactory: FACTORY,
    aereSessionKeyValidator: VALIDATOR,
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
