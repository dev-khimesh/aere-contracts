// Deploy the USDC.e Hyperlane Warp Route.
//
// This script handles BOTH sides; pass --side aere or --side ethereum on the
// hardhat CLI to choose. Required env vars per side:
//
//   AERE side  (--side aere):
//     HYP_MAILBOX_AERE      — Hyperlane Mailbox address on chain 2800
//
//   Ethereum side (--side ethereum):
//     HYP_MAILBOX_ETHEREUM  — Hyperlane Mailbox address on chain 1
//     USDC_ETHEREUM         — 0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48 (native USDC)
//
// After both sides are deployed:
//   1. Foundation calls enrollRouter on each side with the OTHER side's address
//      (bytes32-padded). Sample calldata is printed at the end of each deploy.
//   2. Foundation seeds the Ethereum-side lockbox with a $500 USDC test deposit
//      (per immediate_build_plan TX-W1-020).
//   3. The AERE-side synthetic mints 500 USDC.e to the Foundation's AERE
//      deployer once the message is relayed.
//
// Usage:
//   HYP_MAILBOX_AERE=0x... npx hardhat run scripts/stablecoins/deploy-usdce.js --network aereMainnet
//   HYP_MAILBOX_ETHEREUM=0x... USDC_ETHEREUM=0xa0b8... npx hardhat run scripts/stablecoins/deploy-usdce.js --network mainnet

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = Number(net.chainId);

  console.log("======================================================================");
  console.log("AERE — USDC.e Hyperlane Warp Route deploy");
  console.log("======================================================================");
  console.log("Network chainId:", chainId);
  console.log("Deployer:       ", deployer.address);

  if (chainId === 2800) {
    return deployAereSide(deployer);
  }
  if (chainId === 1) {
    return deployEthereumSide(deployer);
  }
  throw new Error(`Unsupported chain ${chainId} — expected 2800 (AERE) or 1 (Ethereum mainnet).`);
}

/* ----------------------------------- AERE ----------------------------------- */

async function deployAereSide(deployer) {
  const mailbox = process.env.HYP_MAILBOX_AERE;
  if (!mailbox || !ethers.isAddress(mailbox)) {
    throw new Error("Set HYP_MAILBOX_AERE=0x... — Hyperlane Mailbox on chain 2800");
  }

  console.log("Hyperlane Mailbox (AERE):", mailbox);

  // 1) Pre-compute the synthetic address so we can pass it to USDC.e constructor.
  const nonce = await ethers.provider.getTransactionCount(deployer.address);
  const futureSyntheticAddr = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  console.log("Pre-computed synthetic addr:", futureSyntheticAddr);

  // 2) Deploy USDC.e with synthetic as the immutable BRIDGE.
  process.stdout.write("Deploying USDC.e ............................... ");
  const usdce = await (await ethers.getContractFactory("USDCe")).deploy(futureSyntheticAddr);
  await usdce.waitForDeployment();
  const usdceAddr = await usdce.getAddress();
  console.log(usdceAddr);

  // 3) Deploy AereHypERC20Synthetic against the Mailbox + USDC.e.
  process.stdout.write("Deploying AereHypERC20Synthetic ................ ");
  const synth = await (await ethers.getContractFactory("AereHypERC20Synthetic")).deploy(mailbox, usdceAddr, 6);
  await synth.waitForDeployment();
  const synthAddr = await synth.getAddress();
  console.log(synthAddr);

  if (synthAddr.toLowerCase() !== futureSyntheticAddr.toLowerCase()) {
    throw new Error(`Synthetic addr mismatch: predicted ${futureSyntheticAddr} got ${synthAddr}`);
  }
  if ((await usdce.BRIDGE()).toLowerCase() !== synthAddr.toLowerCase()) {
    throw new Error("USDC.e.BRIDGE != synthetic");
  }

  process.stdout.write("Transferring synthetic ownership to Foundation . ");
  await (await synth.transferOwnership(FOUNDATION)).wait();
  console.log("ok");

  const out = {
    chainId: 2800,
    side: "AERE",
    deployer: deployer.address,
    foundation: FOUNDATION,
    blockNumber: await ethers.provider.getBlockNumber(),
    timestamp: Math.floor(Date.now() / 1000),
    addresses: {
      USDCe: usdceAddr,
      AereHypERC20Synthetic: synthAddr,
      HyperlaneMailbox: mailbox,
    },
    nextSteps: [
      "1. Deploy the Ethereum side (--network mainnet).",
      "2. Foundation calls AereHypERC20Synthetic.enrollRouter(1, bytes32(collateralAddr))",
      "   with the Ethereum-side collateral address from step 1.",
      "3. Foundation calls AereHypERC20Collateral.enrollRouter(2800, bytes32(syntheticAddr))",
      "   on Ethereum.",
      "4. Bootstrap deposit: 500 USDC via collateral.transferRemote(2800, foundationAddr, 500e6).",
      "5. Verify 500 USDC.e minted on AERE by querying USDCe.balanceOf(foundationAddr).",
    ],
  };

  const outDir = path.join(__dirname, "..", "..", "deployments", "stablecoins", "usdce");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `chain-2800-deploy.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nDeployment record: ${outPath}`);
}

/* --------------------------------- Ethereum --------------------------------- */

async function deployEthereumSide(deployer) {
  const mailbox = process.env.HYP_MAILBOX_ETHEREUM;
  const usdc = process.env.USDC_ETHEREUM;
  if (!mailbox || !ethers.isAddress(mailbox)) {
    throw new Error("Set HYP_MAILBOX_ETHEREUM=0x... — Hyperlane Mailbox on Ethereum mainnet");
  }
  if (!usdc || !ethers.isAddress(usdc)) {
    throw new Error("Set USDC_ETHEREUM=0xa0b8... — native Circle USDC on Ethereum mainnet");
  }

  console.log("Hyperlane Mailbox (Ethereum):", mailbox);
  console.log("Native USDC (Ethereum):      ", usdc);

  process.stdout.write("Deploying AereHypERC20Collateral ............... ");
  const collateral = await (await ethers.getContractFactory("AereHypERC20Collateral")).deploy(mailbox, usdc);
  await collateral.waitForDeployment();
  const collateralAddr = await collateral.getAddress();
  console.log(collateralAddr);

  process.stdout.write("Transferring ownership to Foundation ............ ");
  await (await collateral.transferOwnership(FOUNDATION)).wait();
  console.log("ok");

  const out = {
    chainId: 1,
    side: "Ethereum",
    deployer: deployer.address,
    foundation: FOUNDATION,
    blockNumber: await ethers.provider.getBlockNumber(),
    timestamp: Math.floor(Date.now() / 1000),
    addresses: {
      AereHypERC20Collateral: collateralAddr,
      NativeUSDC: usdc,
      HyperlaneMailbox: mailbox,
    },
    nextSteps: [
      "1. Foundation calls AereHypERC20Collateral.enrollRouter(2800, bytes32(syntheticAddr))",
      "   on Ethereum, using the AERE-side synthetic address from the AERE deploy.",
      "2. Foundation calls AereHypERC20Synthetic.enrollRouter(1, bytes32(collateralAddr))",
      "   on AERE.",
      "3. Bootstrap: USDC.approve(collateralAddr, 500e6) then",
      "   collateral.transferRemote(2800, bytes32(foundationAddrOnAERE), 500e6, { value: igpFee }).",
    ],
  };

  const outDir = path.join(__dirname, "..", "..", "deployments", "stablecoins", "usdce");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `chain-1-deploy.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`\nDeployment record: ${outPath}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
