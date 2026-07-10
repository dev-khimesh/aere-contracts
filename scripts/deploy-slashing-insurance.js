// deploy-slashing-insurance.js
//
// Deploys AereSlashingInsurance (roadmap #21) on AERE Chain 2800: a native-AERE
// delegator slashing-loss coverage vault. Foundation-only coverage via a
// timelocked + permissionlessly-cancellable claim; per-event cap + global
// cooldown; NO admin withdrawal of principal. It is NOT a token.
//
// Run:
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-slashing-insurance.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "slashing-insurance.json");

// Immutable v1 parameters (honest, conservative defaults; documented on-chain).
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const COVERAGE_BPS = 5000;                          // cover 50% of a reported slash
const PER_EVENT_CAP = ethers.parseEther("50000");   // max 50,000 AERE per coverage
const COOLDOWN_SECONDS = 86400;                     // 1 day between executed payouts
const CLAIM_DELAY = 259200;                         // 3 day cancel window before payout

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address) {
      const code = await ethers.provider.getCode(prev.address);
      if (code && code !== "0x") {
        console.log("already deployed at", prev.address, "- verifying reads and exiting");
        const ex = await ethers.getContractAt("AereSlashingInsurance", prev.address);
        console.log("FOUNDATION:", await ex.FOUNDATION(), "COVERAGE_BPS:", (await ex.COVERAGE_BPS()).toString());
        return;
      }
    }
  }

  const F = await ethers.getContractFactory("AereSlashingInsurance");
  const c = await F.deploy(FOUNDATION, COVERAGE_BPS, PER_EVENT_CAP, COOLDOWN_SECONDS, CLAIM_DELAY);
  await c.waitForDeployment();
  const address = await c.getAddress();
  const deployTx = c.deploymentTransaction();
  const rc = await deployTx.wait();
  console.log("deployed:", address, "(tx", deployTx.hash + ")");

  const code = await ethers.provider.getCode(address);
  if (!code || code === "0x") throw new Error("no code at deployed address");

  // read verification
  const foundation = await c.FOUNDATION();
  const bps = await c.COVERAGE_BPS();
  const cap = await c.PER_EVENT_CAP();
  const cooldown = await c.COOLDOWN_SECONDS();
  const delay = await c.CLAIM_DELAY();
  const coverage100 = await c.coverageFor(ethers.parseEther("100")); // -> 50 AERE
  const avail = await c.available();
  const ready = await c.cooldownReady();
  const nextId = await c.nextClaimId();
  console.log("FOUNDATION       :", foundation);
  console.log("COVERAGE_BPS     :", bps.toString());
  console.log("PER_EVENT_CAP    :", ethers.formatEther(cap), "AERE");
  console.log("COOLDOWN_SECONDS :", cooldown.toString());
  console.log("CLAIM_DELAY      :", delay.toString());
  console.log("coverageFor(100) :", ethers.formatEther(coverage100), "AERE");
  console.log("available()      :", ethers.formatEther(avail), "AERE");
  console.log("cooldownReady()  :", ready, " nextClaimId:", nextId.toString());

  if (foundation.toLowerCase() !== FOUNDATION.toLowerCase()) throw new Error("FOUNDATION mismatch");
  if (bps.toString() !== String(COVERAGE_BPS)) throw new Error("COVERAGE_BPS mismatch");
  if (coverage100 !== ethers.parseEther("50")) throw new Error("coverageFor(100) != 50");

  const out = {
    chainId: Number(net.chainId),
    contract: "AereSlashingInsurance",
    roadmap: "#21 delegator slashing-loss coverage vault (native AERE, not a token)",
    address,
    deployTx: deployTx.hash,
    block: rc.blockNumber,
    codeBytes: (code.length - 2) / 2,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    constructorInputs: {
      foundation: FOUNDATION,
      coverageBps: COVERAGE_BPS,
      perEventCap: PER_EVENT_CAP.toString(),
      cooldownSeconds: COOLDOWN_SECONDS,
      claimDelay: CLAIM_DELAY,
    },
    readVerification: {
      FOUNDATION: foundation,
      COVERAGE_BPS: bps.toString(),
      PER_EVENT_CAP: cap.toString(),
      COOLDOWN_SECONDS: cooldown.toString(),
      CLAIM_DELAY: delay.toString(),
      "coverageFor(100e18)": coverage100.toString(),
      "available()": avail.toString(),
      "cooldownReady()": ready,
      "nextClaimId()": nextId.toString(),
    },
    scopeNotes: [
      "Holds NATIVE AERE only. Mints nothing, has no token units, issues no transferable claim. It is NOT a token.",
      "Coverage is 2-step + timelocked: Foundation proposeCoverage -> CLAIM_DELAY (3d) during which ANYONE may cancelCoverage -> executeCoverage pays the FROZEN payout to the FROZEN delegator.",
      "Per-event cap (50,000 AERE) bounds any single payout; global cooldown (1d) bounds the drain rate.",
      "NO admin withdrawal. The ONLY outflow is executeCoverage paying a delegator named in a claim that survived the public cancel window.",
      "Trust model mirrors AereInsuranceFund: Foundation key compromise alone = NO loss (community cancels); compromise + a full undetected CLAIM_DELAY = at most PER_EVENT_CAP per COOLDOWN.",
    ],
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
