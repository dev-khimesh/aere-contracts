const hre = require("hardhat");
async function main() {
  const [s] = await hre.ethers.getSigners();
  const tx = await s.sendTransaction({ to: "0x0c8e643510Ee21f72de501FE27F8882C517cdA38", value: hre.ethers.parseEther("2") });
  const rc = await tx.wait();
  console.log(`Funded relayer 0x0c8e…dA38 with 10 AERE  tx=${tx.hash}  block=${rc.blockNumber}`);
}
main().catch(e => { console.error(e); process.exit(1); });
