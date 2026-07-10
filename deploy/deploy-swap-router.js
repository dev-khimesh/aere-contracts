// Deploy AereSwapRouter — Uniswap-V2-style periphery for the already-live AereSwapFactory.
//
// Run: PRIVATE_KEY=<deployer> npx hardhat run deploy/deploy-swap-router.js --network aere

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const FACTORY    = "0xf0a8df7BDc25721892475B21271e52D77B0e84DC"; // AereSwapFactory (live)
const WAERE      = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8"; // WAERE (live)

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  console.log("ChainId: ", net.chainId.toString());
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  // Sanity-check that the factory + WAERE we're wiring really exist.
  const fcode = await ethers.provider.getCode(FACTORY);
  const wcode = await ethers.provider.getCode(WAERE);
  if (fcode === "0x") throw new Error("AereSwapFactory not deployed at " + FACTORY);
  if (wcode === "0x") throw new Error("WAERE not deployed at " + WAERE);

  process.stdout.write("Deploying AereSwapRouter... ");
  const F = await ethers.getContractFactory("AereSwapRouter");
  const c = await F.deploy(FACTORY, WAERE);
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log(addr);

  // Read back so the explorer / verifier can sanity-check.
  const f = await c.factory();
  const w = await c.WAERE();
  console.log("  factory:", f);
  console.log("  WAERE:  ", w);

  const out = {
    AereSwapRouter: addr,
    factory: FACTORY,
    WAERE: WAERE,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    foundation: FOUNDATION,
    chainId: 2800,
    note: "Router is stateless and ownerless. Nothing to transfer."
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/swap-router.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/swap-router.json");
  console.log("\nNext steps:");
  console.log("  1. Update sdk-js/src/addresses.ts → add AereSwapRouter");
  console.log("  2. Update website-dist/docs.html + economy.html + swap.html");
  console.log("  3. Re-enable the Swap button in swap.html and wire it to the router ABI");
}

main().catch((e) => { console.error(e); process.exit(1); });
