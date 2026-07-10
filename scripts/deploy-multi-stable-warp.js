// Deploy AereBridgedToken (AERE side) + AereHypERC20Synthetic + AereHypERC20Collateral
// for each new bridged stablecoin (USDT.e / USDe.e / EURC.e).
//
// Pattern matches deploy-wave1-rwa-warp.js. Each stable gets:
//   - AereBridgedToken on AERE chain 2800 (this script)
//   - AereHypERC20Synthetic on AERE 2800 (this script)
//   - AereHypERC20Collateral on Ethereum 1 (separate script, operator action)
//   - Hyperlane router pairing (Foundation tx)
//
// Inputs (env):
//   MAILBOX_AERE        — AERE Hyperlane mailbox address
//   IGP                 — interchain gas paymaster on AERE
//   FOUNDATION          — Foundation Ledger
//   ETH_USDT_TOKEN      — Ethereum USDT address (pre-known constant)
//   ETH_USDE_TOKEN      — Ethereum USDe address
//   ETH_EURC_TOKEN      — Ethereum EURC address
//
// Run: npx hardhat run scripts/deploy-multi-stable-warp.js --network aere

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

const STABLES = [
  {
    key: "USDTe",
    name: "Bridged Tether USD",
    symbol: "USDT.e",
    decimals: 6,
    ethTokenEnv: "ETH_USDT_TOKEN",
    ethTokenDefault: "0xdAC17F958D2ee523a2206206994597C13D831ec7", // Tether USD on mainnet
  },
  {
    key: "USDee",
    name: "Bridged USDe",
    symbol: "USDe.e",
    decimals: 18,
    ethTokenEnv: "ETH_USDE_TOKEN",
    ethTokenDefault: "0x4c9EDD5852cd905f086C759E8383e09bff1E68B3", // Ethena USDe on mainnet
  },
  {
    key: "EURCe",
    name: "Bridged EURC",
    symbol: "EURC.e",
    decimals: 6,
    ethTokenEnv: "ETH_EURC_TOKEN",
    ethTokenDefault: "0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c", // Circle EURC on mainnet
  },
];

async function main() {
  const mailbox = process.env.MAILBOX_AERE;
  const igp = process.env.IGP;
  const foundation = process.env.FOUNDATION;
  if (!mailbox || !igp || !foundation) {
    throw new Error("MAILBOX_AERE, IGP, FOUNDATION env required");
  }

  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("network chainId :", net.chainId.toString());
  console.log("deployer        :", deployer.address);
  console.log("mailbox         :", mailbox);
  console.log("igp             :", igp);
  console.log("foundation      :", foundation);

  const Token = await ethers.getContractFactory("AereBridgedToken");
  const Synthetic = await ethers.getContractFactory("AereHypERC20Synthetic");

  const manifest = {
    chainId: net.chainId.toString(),
    foundation,
    mailbox,
    igp,
    deployedAt: new Date().toISOString(),
    stables: {},
    operatorChecklist: [
      "Set the AERE-side router peer for each Synthetic with the corresponding Ethereum Collateral address (Foundation tx).",
      "Deploy AereHypERC20Collateral on Ethereum mainnet for each stable using the pre-locked Ethereum token addresses below.",
      "Pair each Collateral with its Synthetic via Hyperlane router enrollment (one tx per side).",
      "Add each new bridged token to the Foundation aggregator + AereNavOracle reserve attestation cron.",
      "Publish the addresses on /cross-chain page + .well-known manifest.",
    ],
  };

  for (const s of STABLES) {
    console.log(`\n--- ${s.symbol} ---`);
    const ethToken = process.env[s.ethTokenEnv] || s.ethTokenDefault;
    if (!ethers.isAddress(ethToken)) throw new Error(`Bad ${s.ethTokenEnv}`);

    // Pre-compute synthetic address (deployer nonce + 1) so the token's
    // immutable BRIDGE field points at it.
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const futureSynthetic = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
    console.log("  predicted synthetic:", futureSynthetic);

    const token = await Token.deploy(s.name, s.symbol, s.decimals, futureSynthetic);
    await token.waitForDeployment();
    const tokenAddr = await token.getAddress();
    console.log("  token              :", tokenAddr);

    const synth = await Synthetic.deploy(mailbox, tokenAddr, s.decimals);
    await synth.waitForDeployment();
    const synthAddr = await synth.getAddress();
    console.log("  synthetic          :", synthAddr);
    if (synthAddr.toLowerCase() !== futureSynthetic.toLowerCase()) {
      throw new Error(`CREATE address mismatch for ${s.symbol}`);
    }

    // Sanity: token.BRIDGE points at the just-deployed synthetic.
    const bridgeOnToken = await token.BRIDGE();
    if (bridgeOnToken.toLowerCase() !== synthAddr.toLowerCase()) {
      throw new Error(`token.BRIDGE != synthetic for ${s.symbol}`);
    }

    manifest.stables[s.key] = {
      symbol: s.symbol, name: s.name, decimals: s.decimals,
      tokenAddress: tokenAddr,
      syntheticAddress: synthAddr,
      ethereumSourceToken: ethToken,
    };
  }

  const outDir = path.resolve(__dirname, "../deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `multi-stable-warp-${net.chainId}.json`);
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log("\nmanifest :", outPath);
}

main().catch((e) => { console.error(e); process.exit(1); });
