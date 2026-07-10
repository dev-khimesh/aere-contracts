// Deploy Tier-1.10 Fee Monetization (developer revenue share + treasury slice).

const { ethers } = require("hardhat");
const fs = require("fs");

const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";

// Foundation contracts to pre-register (so dev-share flows back to Foundation
// for these). External devs register their own via fm.register() once deployed.
const FOUNDATION_CONTRACTS = [
  "0x7e84d7d66d5da4cfE46Da67CDEeB05B323e1f5e8", // WAERE
  "0x687933AE7ea4927867AC227F1b60d476003e6119", // AereTreasury
  "0xf0A13823A4bFa86358Fe30aaf1f44A36AcbCf399", // AereOracle (legacy)
  "0x658dD2CD1F798AAb19fEc8FF69A270B2d192CaD1", // AereIdentity
  "0xDdBe942aD9eB0F3E7C541BdCF7CC2cfA29d35aE4", // AereFaucet
  "0xD1f7f12830AdCFd1B7676C8460B9e30602b1f059", // AereCardEscrow
  "0xaD305e4D91e0a9160Bd338Fd1ecb2Ee1645daC44", // AereSecurity
  "0xAbDb01d9A4f41792129b2654Fb6DDB9689360DEc", // AereStaking
  "0xF8bDDad4aDACF9d38711e8f9aFC8a2697aBF0d47", // AereConsensus
  "0xf0a8df7BDc25721892475B21271e52D77B0e84DC", // AereSwapFactory
  "0x7eDa66cd93baAE19530839Bbb28ee36aC8aFAd68", // AereBridge (legacy)
  "0xDad25d2163187DF8AAEcf9EA31b6355315Bb69f1", // AereMiningSubscription
  "0x3f9A9D9CAB005327869396C69bE226ef98039f1c", // AereNFT
  "0x852e07F2619F7F4aD10d9f2aC681310301d99528", // AereNFTMarketplace
  "0x8D77C888e439C4fADb2e23F1567a0A1965F80bCb", // AereGovernanceStaked
  "0x21108c28A849b05aE6b7a3a5bc435C9Bc897E7Ad", // AereLockedStaking
  "0x7526B2E5526EfA84018378b60F2844Dad77523D8", // AereSwapRouter
  "0x696afDF4f814e6Fd6aa45CE14C498ed9375fB2c6", // AereFeeBurnVault
  "0xF86Fb0Eb3262C4e93Dbb349d63023218a5Db713F", // AereYieldFarm
  "0x0607ad23534ee251f359D960f7a6823C6b876b26", // AereMiningDistributor
  "0x19773ba45287A64B05d0BCBD59D1371BF51Bd5D2", // AereEntryPoint
  "0x4058E406475Dbed7056Aee0c808f293F05fEa879", // AereOnboardingPaymaster
  "0xEb6e2Eb24e597C85392DdCD68a1F9b654FffdcB2", // AereTokenPaymaster
  "0xD16C86D792444c2667A26dB62f01b90FC0DaB87b", // AereStakeQuotaPaymaster
  "0xEC22603E8712cBc5c31E53370D10f1a80CcB4DF0", // AereAppPaymasterFactory
  "0xe54c2329f0786CFE3420c566B646148D25477325", // AereMessenger
  "0x61B48615F490A23945988c92835eF35fdD86E837", // AereIGP
  "0xCAB1DBA5f6F06198000C20a974d675f1B3181AbD", // AereSpokePool
  "0x67Fb9830e3a2BC06cEb641cfF3beD87b273ccb29", // AereERC7683
  "0xb7F3354C1E0C5ef89D8b1072a3CEa7FFEf2FfE3F", // AerePyth
  "0xb28A23dc177794DEC2Cacd2738fCc6c5C1Fc4Fe6", // AereOracleAdapter
  "0x25b6317efD8C7d425210F56Ee1E204852CD8213C", // AereRandomnessBeacon
  "0xeBA8De4f61c923a2E43eA8d7233Cf8e1Db5911B5", // AereDrandConsumer
  "0xb4b0eCe9011613A5b84248a9B42a0f309E6F01Ec", // AereCoinbaseSplitter
  "0x9FCA122e87E36D7cba20DbEA7b9b7354A4Cece91", // AereVaultRelayer
  "0xDBD29332a9993d2816EF0bD240288E03a8103f3B", // AereSolverRegistry
  "0x9C2957b1622567B4802E4AFd4c42FB2ec70dE875", // AereSettlement
];

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Deployer:", deployer.address);
  console.log("Balance: ", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("Wrong chain - expected 2800");

  process.stdout.write("Deploying AereFeeMonetization... ");
  const F = await (await ethers.getContractFactory("AereFeeMonetization")).deploy(FOUNDATION);
  await F.waitForDeployment();
  const fAddr = await F.getAddress();
  console.log(fAddr);

  // Bootstrap distributor = deployer (Foundation will rotate to its dedicated distributor).
  let tx = await F.setDistributor(deployer.address, true);
  await tx.wait();
  console.log("  bootstrap distributor:", deployer.address);

  // Pre-register all Foundation-owned contracts so their dev-share flows back to Foundation.
  process.stdout.write(`Pre-registering ${FOUNDATION_CONTRACTS.length} Foundation contracts in batch... `);
  tx = await F.registerBatch(FOUNDATION_CONTRACTS, FOUNDATION);
  await tx.wait();
  console.log("done");

  // Transfer ownership to Foundation.
  tx = await F.transferOwnership(FOUNDATION);
  await tx.wait();
  console.log("  AereFeeMonetization owner -> Foundation");

  const out = {
    AereFeeMonetization: fAddr,
    treasury: FOUNDATION,
    foundationContractsRegistered: FOUNDATION_CONTRACTS.length,
    policy: {
      burnBps: 3750,        // Tier 1.8
      treasuryBps: 500,     // 5% — Foundation treasury, always
      devShareBps: 2000,    // 20% — registered NFT owner (Foundation for Foundation contracts)
      validatorBps_residual: 3750
    },
    bootstrapDistributor: deployer.address,
    foundation: FOUNDATION,
    deployer: deployer.address,
    chainId: 2800,
    deployedAt: new Date().toISOString(),
    nextSteps: [
      "Deploy aere-fm-distributor Docker container on an off-chain host (next to coinbase-forwarder)",
      "Distributor: parse recent blocks, attribute gas per top-level contract, lookup registered tokenIds, call distribute() per cycle",
      "Add /developers.html capability box + developer-revenue.html page",
      "External developers call fm.register(myContract, myWallet) to claim their fee stream"
    ]
  };
  if (!fs.existsSync("deployments")) fs.mkdirSync("deployments");
  fs.writeFileSync("deployments/fee-monetization.json", JSON.stringify(out, null, 2));
  console.log("→ wrote deployments/fee-monetization.json");
}
main().catch((e) => { console.error(e); process.exit(1); });
