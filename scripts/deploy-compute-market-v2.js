// deploy-compute-market-v2.js
//
// Deploys AereComputeMarketV2 on AERE Chain 2800: the self-contained DePIN
// compute coordination + settlement rail (on-chain workload spec + result,
// distinct Disputed status, configurable stake floor). Keeps V1 in place.
//
// Run:
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-compute-market-v2.js --network aere
//
// Env overrides:
//   FOUNDATION  dispute arbiter (default: the AERE Foundation address, same as V1)
//   MIN_STAKE   stake floor in AERE (default: 0.1) - a bootstrap parameter; the
//               rail is native-AERE, and the floor is a governance choice.

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "compute-market-v2.json");
const FOUNDATION = process.env.FOUNDATION || "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const MIN_STAKE = ethers.parseEther(process.env.MIN_STAKE || "0.1");

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  console.log("foundation:", FOUNDATION);
  console.log("minStake:", ethers.formatEther(MIN_STAKE), "AERE");

  const M = await ethers.getContractFactory("AereComputeMarketV2");
  const m = await M.deploy(FOUNDATION, MIN_STAKE);
  await m.waitForDeployment();
  const address = await m.getAddress();
  const deployTx = m.deploymentTransaction();
  console.log("deployed:", address, "(tx", deployTx.hash + ")");

  // sanity reads
  const minOnChain = await m.MIN_STAKE();
  const foundationOnChain = await m.FOUNDATION();
  console.log("MIN_STAKE on-chain:", ethers.formatEther(minOnChain));
  console.log("FOUNDATION on-chain:", foundationOnChain);
  if (minOnChain !== MIN_STAKE) throw new Error("MIN_STAKE mismatch after deploy");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereComputeMarketV2",
    address,
    foundation: foundationOnChain,
    minStakeWei: MIN_STAKE.toString(),
    minStakeAere: ethers.formatEther(MIN_STAKE),
    supersedes: {
      contract: "AereComputeMarket",
      address: "0xf0c8178a5d9feb0f70C5f184e79edeEDaddcF350",
      note: "V1 kept live. V2 adds on-chain spec/result bytes (self-contained, verifiable), a distinct Disputed status (closes a re-submit griefing path), and a configurable stake floor.",
    },
    note: "DePIN compute coordination + settlement rail, native AERE. Rail is operational; real GPU/compute supply is adoption-gated like validator decentralisation.",
    deployTx: deployTx.hash,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
