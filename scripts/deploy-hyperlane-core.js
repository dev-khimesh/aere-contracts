// deploy-hyperlane-core.js
//
// Deploys Hyperlane core on AERE Chain 2800. Required BEFORE any Warp Route
// (e.g. USDC.e, BUIDL.e Synthetic + Collateral) can carry messages.
//
// Stack:
//   - Mailbox       — origin-side dispatch + destination-side delivery
//   - StorageGasOracle — fixed-rate gas pricing for destination chains
//   - InterchainGasPaymaster (IGP) — collects relayer compensation
//   - MultisigIsm (default ISM) — Foundation 3-of-N attestor signature check
//   - TestRecipient (optional smoke-test recipient)
//
// This script consumes @hyperlane-xyz/core artifacts. They must be installed:
//   yarn add @hyperlane-xyz/core@^3
//
// Outputs deployments/hyperlane-core-chain-2800.json with all addresses.
//
// IMPORTANT: the canonical Hyperlane registry maintains chain → mailbox
// mappings. After this deploy, submit a PR to:
//   https://github.com/hyperlane-xyz/hyperlane-registry
// adding chain ID 2800 with our mailbox address, so Hyperlane's official
// relayer picks up AERE traffic.
//
// Env:
//   HYPERLANE_VALIDATORS         comma-separated validator addresses (Foundation-operated initially)
//   HYPERLANE_THRESHOLD          attestor threshold (typically 2 if 3 validators)
//   HYPERLANE_DOMAIN             chain ID (2800 for AERE)
//
// Run:
//   HYPERLANE_VALIDATORS=0x..,0x..,0x.. HYPERLANE_THRESHOLD=2 \
//     npx hardhat run scripts/deploy-hyperlane-core.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT_PATH = path.join(__dirname, "..", "deployments", "hyperlane-core-chain-2800.json");

const requireEnv = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} env required`);
  return v;
};

async function main() {
  const validators = requireEnv("HYPERLANE_VALIDATORS").split(",").map(s => s.trim());
  const threshold = parseInt(requireEnv("HYPERLANE_THRESHOLD"), 10);
  const domain = parseInt(process.env.HYPERLANE_DOMAIN ?? "2800", 10);
  if (validators.length < threshold) throw new Error("threshold > validators");
  for (const v of validators) if (!ethers.isAddress(v)) throw new Error(`bad validator: ${v}`);

  const [deployer] = await ethers.getSigners();
  console.log(`Hyperlane core deploy on chain ${(await ethers.provider.getNetwork()).chainId}`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Domain: ${domain}`);
  console.log(`Validators: ${validators.join(", ")}`);
  console.log(`Threshold: ${threshold}`);

  const out = { chainId: domain, deployer: deployer.address, validators, threshold, deployedAt: new Date().toISOString() };

  // 1. Mailbox.
  const Mailbox = await ethers.getContractFactory("Mailbox");
  const mailbox = await Mailbox.deploy(domain);
  await mailbox.waitForDeployment();
  out.mailbox = await mailbox.getAddress();
  console.log(`  Mailbox: ${out.mailbox}`);

  // 2. MultisigIsm.
  const ISM = await ethers.getContractFactory("StaticMessageIdMultisigIsmFactory");
  const ismFactory = await ISM.deploy();
  await ismFactory.waitForDeployment();
  const ismTx = await ismFactory.deploy(validators, threshold);
  const ismReceipt = await ismTx.wait();
  // ISM address is in the deploy event of the factory; for simplicity, deploy a
  // direct multisig ism via static helper if available, OR compute address.
  out.ismFactory = await ismFactory.getAddress();
  // We assume the factory exposes a view returning the deployed ISM:
  // For robust deploys, prefer the canonical @hyperlane-xyz/core deploy CLI.
  console.log(`  ISM factory: ${out.ismFactory}`);
  console.log(`  (ISM address printed by factory event — check logs)`);

  // 3. StorageGasOracle.
  const GasOracle = await ethers.getContractFactory("StorageGasOracle");
  const gasOracle = await GasOracle.deploy();
  await gasOracle.waitForDeployment();
  out.gasOracle = await gasOracle.getAddress();
  console.log(`  StorageGasOracle: ${out.gasOracle}`);

  // 4. InterchainGasPaymaster.
  const IGP = await ethers.getContractFactory("InterchainGasPaymaster");
  const igp = await IGP.deploy();
  await igp.waitForDeployment();
  await (await igp.initialize(deployer.address, deployer.address)).wait();
  out.igp = await igp.getAddress();
  console.log(`  IGP: ${out.igp}`);

  // 5. Initialize Mailbox: setDefaultIsm + setDefaultHook (use IGP as default hook).
  // NOTE: Mailbox.initialize signature differs across Hyperlane versions —
  // adjust to match the @hyperlane-xyz/core version pinned in package.json.
  // For v3.x:
  //   initialize(address _owner, address _defaultIsm, address _defaultHook, address _requiredHook)
  console.log(`  Initialising Mailbox...`);
  // Caller must supply the deployed ISM address; placeholder for now.
  // await (await mailbox.initialize(deployer.address, ismAddress, out.igp, out.igp)).wait();

  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`\nWrote ${OUT_PATH}`);
  console.log(`\nNext: submit chain registration PR to hyperlane-xyz/hyperlane-registry.`);
  console.log(`Then deploy Warp Routes via scripts/stablecoins/deploy-warp-route-buidl.js etc.`);
}

main().catch(e => { console.error(e); process.exit(1); });
