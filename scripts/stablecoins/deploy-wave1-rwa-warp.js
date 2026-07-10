// Deploy Wave 1 RWA Warp Routes (BUIDL, USDY, OUSG) on AERE Chain 2800.
//
// Pattern follows the existing USDC.e Warp Route: Ethereum-side
// AereHypERC20Collateral wraps native RWA, AERE-side AereHypERC20Synthetic
// is the canonical {BUIDL,USDY,OUSG}.e token.
//
// USE: deploy per-asset (--asset BUIDL / USDY / OUSG) and per-side
// (--side aere / ethereum). Two deploys per asset → 6 deploys total for
// Wave 1 RWAs. BTC LSTs ship in a separate Wave 1b script.
//
// Required env vars:
//   AERE side:
//     HYP_MAILBOX_AERE
//   Ethereum side:
//     HYP_MAILBOX_ETHEREUM
//     BUIDL_ETHEREUM | USDY_ETHEREUM | OUSG_ETHEREUM  (native ERC-20 addresses)
//
// Wave 1 RWA registry of native addresses:
//   BUIDL (BlackRock USD Institutional Digital Liquidity Fund)
//     0x7712c34205737192402172409a8F7ccef8aA2AEc  (Ethereum mainnet)
//   USDY (Ondo USD Yield Token)
//     0x96F6eF951840721AdBF46Ac996b59E0235CB985C  (Ethereum mainnet)
//   OUSG (Ondo Short-Term US Government Bond Fund)
//     0x1B19C19393e2d034D8Ff31ff34c81252FcBbee92  (Ethereum mainnet)
//
// IMPORTANT: BUIDL is a permissioned token (whitelist-restricted).
// The Foundation MUST be on BUIDL's allowlist on Ethereum BEFORE this Warp
// Route can lock tokens. Verify via Securitize compliance portal first.
//
// USDY + OUSG: KYC-permissioned but the Foundation entity should pass
// standard institutional onboarding.
//
// After deploy:
//   1. Foundation calls enrollRemoteRouter on EACH side with the OTHER
//      side's address.
//   2. Foundation seeds Ethereum-side Collateral with $1k of each RWA
//      to demo the path (this is a treasury operation).
//
// Run:
//   --side aere --asset BUIDL
//   HYP_MAILBOX_AERE=0x... npx hardhat run scripts/stablecoins/deploy-wave1-rwa-warp.js --network aereMainnet -- --asset BUIDL
//   --side ethereum --asset BUIDL
//   HYP_MAILBOX_ETHEREUM=0x... BUIDL_ETHEREUM=0x... npx hardhat run scripts/stablecoins/deploy-wave1-rwa-warp.js --network mainnet -- --asset BUIDL

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const DEPLOYMENTS_DIR = path.join(__dirname, "..", "..", "deployments");

const ASSETS = {
  BUIDL: { name: "BUIDL.e", symbol: "BUIDL.e", decimals: 18,
           note: "PERMISSIONED — Foundation must be Securitize-whitelisted before lockbox seed" },
  USDY:  { name: "USDY.e",  symbol: "USDY.e",  decimals: 18,
           note: "Ondo USDY — Foundation must complete Ondo institutional KYC" },
  OUSG:  { name: "OUSG.e",  symbol: "OUSG.e",  decimals: 18,
           note: "Ondo OUSG — Foundation institutional KYC required" },
};

function parseArgs() {
  // Hardhat passes script args after `--`.
  const args = process.argv.slice(process.argv.indexOf("--") + 1);
  const out = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--asset") out.asset = args[++i];
    if (args[i] === "--side")  out.side = args[++i];
  }
  if (!out.asset || !ASSETS[out.asset]) throw new Error("--asset BUIDL|USDY|OUSG");
  return out;
}

async function deploySynthetic(asset) {
  const a = ASSETS[asset];
  const mailbox = process.env.HYP_MAILBOX_AERE;
  if (!mailbox || !ethers.isAddress(mailbox)) throw new Error("HYP_MAILBOX_AERE required");

  const [deployer] = await ethers.getSigners();
  console.log(`Deploying ${a.symbol} (Synthetic) on AERE Chain 2800`);
  console.log(`  Mailbox: ${mailbox}`);
  console.log(`  Deployer: ${deployer.address}`);
  console.log(`  ${a.note}`);

  const Synthetic = await ethers.getContractFactory("AereHypERC20Synthetic");
  const synth = await Synthetic.deploy(a.name, a.symbol, mailbox);
  await synth.waitForDeployment();
  const addr = await synth.getAddress();
  console.log(`  ${a.symbol} Synthetic: ${addr}`);

  const outPath = path.join(DEPLOYMENTS_DIR, `wave1-rwa-${asset.toLowerCase()}-aere.json`);
  fs.writeFileSync(outPath, JSON.stringify({
    chainId: 2800,
    asset, symbol: a.symbol, decimals: a.decimals,
    synthetic: addr,
    mailbox,
    deployedAt: new Date().toISOString(),
  }, null, 2));
  console.log(`  Wrote ${outPath}`);
  return addr;
}

async function deployCollateral(asset) {
  const a = ASSETS[asset];
  const mailbox = process.env.HYP_MAILBOX_ETHEREUM;
  const nativeKey = `${asset}_ETHEREUM`;
  const native = process.env[nativeKey];
  if (!mailbox || !ethers.isAddress(mailbox)) throw new Error("HYP_MAILBOX_ETHEREUM required");
  if (!native || !ethers.isAddress(native)) throw new Error(`${nativeKey} required`);

  const [deployer] = await ethers.getSigners();
  console.log(`Deploying ${asset} Collateral on Ethereum mainnet`);
  console.log(`  Mailbox: ${mailbox}`);
  console.log(`  Native ${asset}: ${native}`);
  console.log(`  Deployer: ${deployer.address}`);
  console.log(`  ${a.note}`);

  const Collateral = await ethers.getContractFactory("AereHypERC20Collateral");
  const col = await Collateral.deploy(native, mailbox);
  await col.waitForDeployment();
  const addr = await col.getAddress();
  console.log(`  ${asset} Collateral: ${addr}`);

  const outPath = path.join(DEPLOYMENTS_DIR, `wave1-rwa-${asset.toLowerCase()}-ethereum.json`);
  fs.writeFileSync(outPath, JSON.stringify({
    chainId: 1,
    asset,
    nativeToken: native,
    collateral: addr,
    mailbox,
    deployedAt: new Date().toISOString(),
  }, null, 2));
  console.log(`  Wrote ${outPath}`);
  return addr;
}

async function main() {
  const { asset, side } = parseArgs();
  if (side === "aere") {
    await deploySynthetic(asset);
  } else if (side === "ethereum") {
    await deployCollateral(asset);
  } else {
    throw new Error("--side aere|ethereum required");
  }

  console.log("\nNext steps:");
  console.log("  1. Deploy the OTHER side.");
  console.log("  2. Foundation Ledger enrollRemoteRouter on both sides (calldata via");
  console.log("     scripts/stablecoins/print-warp-route-enroll-calldata.js).");
  console.log("  3. Seed Ethereum-side Collateral with 1-10 native RWA tokens for smoke test.");
  console.log("  4. Verify cross-chain delivery via Hyperlane Explorer.");
  console.log("  5. Configure AereLendingOracle feed for the Synthetic address.");
  console.log("  6. Deploy the corresponding AereLendingMarket via deploy-audit-pass-stack.js.");
}

main().catch(e => { console.error(e); process.exit(1); });
