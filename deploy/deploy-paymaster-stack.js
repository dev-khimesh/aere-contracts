// Deploy the Tier-1.3 paymaster stack:
//   AereEntryPoint                (lightweight EP, OZ-v4 compatible)
//   AereOnboardingPaymaster       (Foundation-funded, capped, lifetime per-sender cap)
//   AereTokenPaymaster            (user pays gas in dUSD/USDT/USDC/etc)
//   AereStakeQuotaPaymaster       (stake AERE → daily free-tx quota)
//   AereAppPaymasterFactory       (each dApp deploys its own via the factory)
//
// Owners (where applicable) → Foundation.

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const STAKING        = "0xAbDb01d9A4f41792129b2654Fb6DDB9689360DEc"; // AereStaking
const LOCKED_STAKING = "0x21108c28A849b05aE6b7a3a5bc435C9Bc897E7Ad"; // AereLockedStaking
const ORACLE         = "0xf0A13823A4bFa86358Fe30aaf1f44A36AcbCf399"; // AereOracle

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  // 1. EntryPoint
  process.stdout.write("Deploying AereEntryPoint... ");
  const EP = await (await ethers.getContractFactory("AereEntryPoint")).deploy();
  await EP.waitForDeployment();
  const epAddr = await EP.getAddress();
  console.log(epAddr);

  // 2. OnboardingPaymaster
  process.stdout.write("Deploying AereOnboardingPaymaster... ");
  const OB = await (await ethers.getContractFactory("AereOnboardingPaymaster")).deploy(epAddr);
  await OB.waitForDeployment();
  const obAddr = await OB.getAddress();
  console.log(obAddr);

  // 3. TokenPaymaster
  process.stdout.write("Deploying AereTokenPaymaster... ");
  const TP = await (await ethers.getContractFactory("AereTokenPaymaster")).deploy(epAddr, ORACLE);
  await TP.waitForDeployment();
  const tpAddr = await TP.getAddress();
  console.log(tpAddr);

  // 4. StakeQuotaPaymaster
  process.stdout.write("Deploying AereStakeQuotaPaymaster... ");
  const SQ = await (await ethers.getContractFactory("AereStakeQuotaPaymaster")).deploy(epAddr, STAKING, LOCKED_STAKING);
  await SQ.waitForDeployment();
  const sqAddr = await SQ.getAddress();
  console.log(sqAddr);

  // 5. AppPaymasterFactory
  process.stdout.write("Deploying AereAppPaymasterFactory... ");
  const FF = await (await ethers.getContractFactory("AereAppPaymasterFactory")).deploy(epAddr);
  await FF.waitForDeployment();
  const ffAddr = await FF.getAddress();
  console.log(ffAddr);

  // Transfer ownership of the three Foundation-managed paymasters → Foundation.
  // (AppPaymasterFactory is permissionless; no owner.)
  let tx;
  tx = await OB.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  OnboardingPaymaster owner -> Foundation");
  tx = await TP.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  TokenPaymaster owner -> Foundation");
  tx = await SQ.transferOwnership(FOUNDATION); await tx.wait();
  console.log("  StakeQuotaPaymaster owner -> Foundation");

  const out = {
    AereEntryPoint: epAddr,
    AereOnboardingPaymaster: obAddr,
    AereTokenPaymaster: tpAddr,
    AereStakeQuotaPaymaster: sqAddr,
    AereAppPaymasterFactory: ffAddr,
    foundation: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    nextSteps: [
      "Foundation funds OnboardingPaymaster: send AERE + call entryPoint.depositTo(onboardingPM)",
      "Foundation enables tokens on TokenPaymaster: setToken(USDT, keccak256('USDT/USD'), 6, true)",
      "Foundation adds AERE/USD feed to AereOracle so TokenPaymaster prices conversions correctly",
      "Foundation pre-funds StakeQuotaPaymaster seed; route 5% block-reward to it via validator config (separate workstream)",
      "A partner app calls factory.createPaymaster() to deploy its own AereAppPaymaster, funds it from the app's treasury, whitelists the app's contract addresses",
      "Register AERE chain 2800 + this EntryPoint with Pimlico / Biconomy / ZeroDev bundlers"
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/paymaster-stack.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/paymaster-stack.json");
}

main().catch((e) => { console.error(e); process.exit(1); });
