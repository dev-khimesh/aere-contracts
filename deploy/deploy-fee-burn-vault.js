// Deploy AereFeeBurnVault — the on-chain burn endpoint for protocol fees.
// Stateless and ownerless; no transferOwnership needed.

const { ethers } = require("hardhat");
const fs = require("fs");

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  process.stdout.write("Deploying AereFeeBurnVault... ");
  const F = await ethers.getContractFactory("AereFeeBurnVault");
  const c = await F.deploy();
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log(addr);

  const out = {
    AereFeeBurnVault: addr,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    chainId: 2800,
    note: "Stateless sink — no admin, no withdraw. Any AERE/ERC20 sent here is permanently held; call sweepToZero() to send accumulated AERE to 0x0."
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/fee-burn-vault.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/fee-burn-vault.json");
}
main().catch((e) => { console.error(e); process.exit(1); });
