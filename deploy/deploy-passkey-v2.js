// Tier 1.16 — Deploy AereEntryPointV2 + AerePasskeyAccountFactoryV2.

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const net = await hre.ethers.provider.getNetwork();
  console.log(`chainId=${net.chainId}  deployer=${deployer.address}`);
  console.log(`balance: ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(deployer.address))} AERE\n`);

  // 1) Deploy AereEntryPointV2
  console.log("=== AereEntryPointV2 ===");
  const EP = await hre.ethers.getContractFactory("AereEntryPointV2");
  const ep = await EP.deploy();
  await ep.waitForDeployment();
  const epAddr = await ep.getAddress();
  console.log(`addr: ${epAddr}\n`);

  // 2) Deploy AerePasskeyAccountFactoryV2 (binds to the EntryPoint above)
  console.log("=== AerePasskeyAccountFactoryV2 ===");
  const F = await hre.ethers.getContractFactory("AerePasskeyAccountFactoryV2");
  const f = await F.deploy(epAddr);
  await f.waitForDeployment();
  const fAddr = await f.getAddress();
  const initHash = await f.ACCOUNT_INIT_CODE_HASH();
  console.log(`addr:               ${fAddr}`);
  console.log(`defaultEntryPoint:  ${await f.defaultEntryPoint()}`);
  console.log(`account init hash:  ${initHash}\n`);

  // 3) Sanity — counterfactual address for a dummy owner set.
  const dummyX = "0x1111111111111111111111111111111111111111111111111111111111111111";
  const dummyY = "0x2222222222222222222222222222222222222222222222222222222222222222";
  const dummyPubkeyOwner = hre.ethers.AbiCoder.defaultAbiCoder().encode(["bytes32","bytes32"], [dummyX, dummyY]);
  const counterfactual = await f.predictAddress([dummyPubkeyOwner], 0);
  console.log(`Counterfactual for dummy single-passkey owner set: ${counterfactual}\n`);

  // Persist
  const out = {
    chainId: Number(net.chainId),
    deployedAt: new Date().toISOString(),
    block: await hre.ethers.provider.getBlockNumber(),
    deployer: deployer.address,
    aereEntryPointV2: epAddr,
    aerePasskeyAccountFactoryV2: fAddr,
    accountInitCodeHash: initHash,
    sampleCounterfactual: counterfactual,
    legacy_v1_factory: "0xfB0eF980667A79Fe1AB69c5f2d512118F1B30739",
    notes: "V2 adds MultiOwnable, ERC-4337 validateUserOp, EIP-1271 isValidSignature, and direct executeWithPasskey path. V1 factory retained for legacy demo accounts."
  };
  const outPath = path.join(__dirname, "..", "deployments", "passkey-v2.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
