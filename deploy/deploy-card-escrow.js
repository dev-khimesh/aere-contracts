const hre = require("hardhat");

async function main() {
  const TREASURY = "0x658dD2CD1F798AAb19fEc8FF69A270B2d192CaD1";
  const IDENTITY = "0xfd8dF7fc2FB7bA2019c5ef7df31c204589B6DAEe";
  // keccak256("KYC_TIER_2"): card program brief requires KYC tier >= 2
  const REQUIRED_CLAIM = hre.ethers.id("KYC_TIER_2");

  const [deployer] = await hre.ethers.getSigners();
  console.log("Deployer:", deployer.address);
  const bal = await hre.ethers.provider.getBalance(deployer.address);
  console.log("Balance:", hre.ethers.formatEther(bal), "AERE");

  const F = await hre.ethers.getContractFactory("AereCardEscrow");
  const c = await F.deploy(TREASURY, IDENTITY, REQUIRED_CLAIM);
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log("AereCardEscrow:", addr);
  console.log("  treasury:", TREASURY);
  console.log("  identity:", IDENTITY);
  console.log("  requiredClaim:", REQUIRED_CLAIM, "(KYC_TIER_2)");
}

main().catch((e) => { console.error(e); process.exit(1); });
