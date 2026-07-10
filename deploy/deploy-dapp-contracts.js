// Workstream 1: deploy the 6 dApp contracts missing on the 2.8B chain.
// Makes swap.html / bridge.html / dao.html / mining.html / nft.html functional.
// Owner of every Ownable contract is transferred to Foundation post-deploy.
//
// Run: PRIVATE_KEY=<deployer> npx hardhat run deploy/deploy-dapp-contracts.js --network aere

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const WAERE = "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8"; // live wrapped AERE

async function main() {
  const [deployer] = await ethers.getSigners();
  const bal = await ethers.provider.getBalance(deployer.address);
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(bal), "AERE");
  console.log("ChainId: ", net.chainId.toString());
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  const out = {};

  async function deploy(name, factoryName, args = []) {
    process.stdout.write(`Deploying ${name}... `);
    const F = await ethers.getContractFactory(factoryName);
    const c = await F.deploy(...args);
    await c.waitForDeployment();
    const addr = await c.getAddress();
    out[name] = addr;
    console.log(addr);
    return c;
  }

  async function transferToFoundation(c, name) {
    try {
      const tx = await c.transferOwnership(FOUNDATION);
      await tx.wait();
      console.log(`  ↳ ${name} owner -> Foundation`);
    } catch (e) {
      console.log(`  ↳ ${name} no transferOwnership (skip): ${e.shortMessage || e.message}`);
    }
  }

  // 1. AereSwapFactory(WAERE, feeToSetter) - V2-style AMM factory
  await deploy("AereSwapFactory", "AereSwapFactory", [WAERE, FOUNDATION]);

  // 2. AereBridge(initialSigners[], threshold) - Foundation as sole signer, 1-of-1
  //    (founder controls it; additional signers can be added later via governance)
  const bridge = await deploy("AereBridge", "AereBridge", [[FOUNDATION], 1]);
  await transferToFoundation(bridge, "AereBridge");

  // 3. AereGovernance(aereToken) - voting power read from WAERE balances
  const gov = await deploy("AereGovernance", "AereGovernance", [WAERE]);
  await transferToFoundation(gov, "AereGovernance");

  // 4. AereMiningSubscription(foundationTreasury)
  const mining = await deploy("AereMiningSubscription", "AereMiningSubscription", [FOUNDATION]);
  await transferToFoundation(mining, "AereMiningSubscription");

  // 5. AereNFT(feeRecipient)
  const nft = await deploy("AereNFT", "AereNFT", [FOUNDATION]);
  await transferToFoundation(nft, "AereNFT");

  // 6. AereNFTMarketplace(feeRecipient)
  const market = await deploy("AereNFTMarketplace", "AereNFTMarketplace", [FOUNDATION]);
  await transferToFoundation(market, "AereNFTMarketplace");

  // Save manifest
  out.deployedAt = new Date().toISOString();
  out.deployer = deployer.address;
  out.foundation = FOUNDATION;
  out.chainId = 2800;
  fs.writeFileSync("deployments/dapp-contracts.json", JSON.stringify(out, null, 2));
  console.log("\nSaved: deployments/dapp-contracts.json");
  console.log("\nFinal addresses:");
  for (const [k, v] of Object.entries(out)) {
    if (k.match(/^[A-Z]/)) console.log(`  ${k.padEnd(24)} ${v}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
