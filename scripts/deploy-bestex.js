// Deploy AereBestExReceipt — MiCA Article 78 best-execution receipts.
//
// Inputs (env):
//   FOUNDATION  — required, address of the Foundation Ledger (will own the
//                 CASP registry; can register / pause CASPs but cannot
//                 amend or delete any receipt).
//
// Run: npx hardhat run scripts/deploy-bestex.js --network aere
//
// After deploy:
//   1. Publish the contract address to website .well-known.
//   2. Stand up a public dashboard listing registered CASPs + receipt counts.
//   3. Foundation registers CASPs in the order their applications + MiCA
//      licence numbers + LEIs are validated off-chain. ALL Foundation calls
//      MUST originate from the Ledger; no relayed tx.

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");

async function main() {
  const foundation = process.env.FOUNDATION;
  if (!foundation) throw new Error("FOUNDATION env required");
  if (!ethers.isAddress(foundation)) throw new Error("FOUNDATION not a valid address");

  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("network chainId :", net.chainId.toString());
  console.log("deployer        :", deployer.address);
  console.log("foundation      :", foundation);

  const F = await ethers.getContractFactory("AereBestExReceipt");
  const r = await F.deploy(foundation);
  await r.waitForDeployment();
  const addr = await r.getAddress();

  // sanity: FOUNDATION immutable matches what we passed.
  const onchainFoundation = await r.FOUNDATION();
  if (onchainFoundation.toLowerCase() !== foundation.toLowerCase()) {
    throw new Error(`FOUNDATION mismatch: on-chain ${onchainFoundation} != arg ${foundation}`);
  }

  console.log("\n--- DEPLOYED ---");
  console.log("AereBestExReceipt :", addr);
  console.log("FOUNDATION imm.   :", onchainFoundation);

  // Persist the address + a tiny CASP-registration calldata template so the
  // Foundation Ledger can produce its first tx without any further compile.
  const out = {
    contract: "AereBestExReceipt",
    address: addr,
    chainId: net.chainId.toString(),
    foundation,
    deployedAt: new Date().toISOString(),
    selectorRegisterCasp: "0x21231b18", // registerCasp(address,bytes32)
    selectorSetCaspPaused: "0xa6ae9dbc", // setCaspPaused(address,bool)
    notes: [
      "FOUNDATION is immutable. To replace, redeploy + migrate (publish migration plan first).",
      "CASPs cannot be removed once registered, only paused. This is by design — historical " +
        "receipts must remain queryable + verifiable, so the issuer stays addressable.",
      "Compute licenceRef = keccak256(MiCA-licence-number || NCA-code || LEI) OFF-chain and " +
        "publish the components in a Foundation-signed Markdown post.",
    ],
  };

  const outDir = path.resolve(__dirname, "../deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `bestex-${net.chainId}.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log("manifest        :", outPath);
}

main().catch((e) => { console.error(e); process.exit(1); });
