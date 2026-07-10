// deploy-blockstm-registry.js
//
// Deploys AereBlockSTMRegistry (roadmap #33) on AERE Chain 2800 and verifies it
// live: non-empty code + a hintsFor() read on an unpublished key returns the
// empty/zero HintSet. Opt-in advisory slot-hint metadata for the eventual
// Block-STM Besu fork; no admin over others.
//
// Run:
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-blockstm-registry.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "block-stm-registry.json");

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  // idempotency: reuse if already deployed with code on-chain
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address) {
      const code = await ethers.provider.getCode(prev.address);
      if (code && code !== "0x") {
        console.log("already deployed at", prev.address, "- verifying read and exiting");
        const existing = await ethers.getContractAt("AereBlockSTMRegistry", prev.address);
        const hf = await existing.hintsFor(deployer.address, "0x00000000");
        console.log("hintsFor(unpublished) publisher:", hf[0], "hints:", hf[1].length, "publishedAt:", hf[2].toString());
        return;
      }
    }
  }

  const F = await ethers.getContractFactory("AereBlockSTMRegistry");
  const c = await F.deploy();
  await c.waitForDeployment();
  const address = await c.getAddress();
  const deployTx = c.deploymentTransaction();
  const rc = await deployTx.wait();
  console.log("deployed:", address, "(tx", deployTx.hash + ")");

  const code = await ethers.provider.getCode(address);
  if (!code || code === "0x") throw new Error("no code at deployed address");

  // read verification: unpublished (target, selector) -> (0x0, [], 0)
  const hf = await c.hintsFor(deployer.address, "0x00000000");
  const pub = await c.publisherOf(deployer.address, "0x00000000");
  console.log("hintsFor.publisher :", hf[0], " hints:", hf[1].length, " publishedAt:", hf[2].toString());
  console.log("publisherOf        :", pub);
  if (hf[0] !== ethers.ZeroAddress || hf[1].length !== 0 || pub !== ethers.ZeroAddress) {
    throw new Error("unexpected non-empty hint set for unpublished key");
  }

  const out = {
    chainId: Number(net.chainId),
    contract: "AereBlockSTMRegistry",
    roadmap: "#33 parallel-EVM Block-STM opt-in r/w hint registry (advisory metadata)",
    address,
    deployTx: deployTx.hash,
    block: rc.blockNumber,
    codeBytes: (code.length - 2) / 2,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    readVerification: {
      "hintsFor(unpublished).publisher": hf[0],
      "hintsFor(unpublished).hints.length": hf[1].length,
      "hintsFor(unpublished).publishedAt": hf[2].toString(),
      "publisherOf(unpublished)": pub,
    },
    scopeNotes: [
      "Advisory only. Publishing hints cannot change execution semantics; the scheduler re-validates the actual r/w set. No admin, no Foundation gate.",
      "First publisher for a (target,selector) must be the target itself or its Ownable owner; only that publisher can update or clear.",
      "L1 (Besu) executes sequentially today; this is metadata for the eventual Block-STM fork. The concrete parallel executor lives in the rollup layer.",
    ],
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
