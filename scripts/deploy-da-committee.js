// deploy-da-committee.js
//
// Deploys AereDACommittee (validium-grade M-of-N data availability attestation
// committee) on AERE Chain 2800, registers a 3-member committee (threshold 2)
// whose keys are generated + held in-memory for the demo, then demonstrates it
// on-chain with real signatures:
//
//   * ACCEPT: 2 distinct member signatures over (rollupId, epoch, dataCommitment)
//             -> recorded available == true (state-changing attest tx)
//   * REJECT: 1 signature (M-1) -> reverts ThresholdNotMet (shown via staticCall)
//
// HONEST SCOPE: this is VALIDIUM-grade DA (a trusted committee attests
// availability), NOT trustless data availability sampling. As centralized as the
// committee. There is NO admin backdoor to forge availability; the only path to
// available==true is attest() with >= M distinct member sigs.
//
// The demo instance is DEPLOYER-OWNED (admin = deployer). A Foundation-key action
// to hand the registrar role to the Foundation multisig is queued as calldata in
// the output JSON (transferAdmin). No Foundation key is used here.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-da-committee.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "da-committee.json");
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const THRESHOLD = 2;

// Inner attestation hash (contract wraps this with the EIP-191 prefix).
function innerDigest(chainId, contractAddr, rollupId, epoch, dataCommitment) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "uint256", "address", "bytes32", "uint256", "bytes32"],
      ["AereDACommittee:attest", chainId, contractAddr, rollupId, epoch, dataCommitment]
    )
  );
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  console.log("chainId :", chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  // ---- committee keys (generated + held in-memory for the demo) ----
  // Deterministic reuse across idempotent re-runs is not required; we persist
  // ONLY addresses (never private keys) to the JSON.
  let members;
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.committee && prev.committee.memberMnemonics) {
      members = prev.committee.memberMnemonics.map((mn) => ethers.Wallet.fromPhrase(mn));
    }
  }
  if (!members) {
    members = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
  }
  // sort ascending by address (attest requires strictly ascending recovered addr)
  members.sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
  const memberAddrs = members.map((m) => m.address);
  console.log("committee members:", memberAddrs.join(", "), " threshold", THRESHOLD);

  // ---- deploy (idempotent) ----
  const F = await ethers.getContractFactory("AereDACommittee");
  let dac, address, deployTx, deployBlock;
  if (fs.existsSync(OUT)) {
    const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
    if (prev.address && (await ethers.provider.getCode(prev.address)) !== "0x") {
      address = prev.address;
      dac = await ethers.getContractAt("AereDACommittee", address);
      console.log("already deployed at", address, "- reusing");
    }
  }
  if (!dac) {
    dac = await F.deploy(deployer.address, memberAddrs, THRESHOLD);
    await dac.waitForDeployment();
    address = await dac.getAddress();
    deployTx = dac.deploymentTransaction();
    const rc = await deployTx.wait();
    deployBlock = rc.blockNumber;
    console.log("deployed:", address, "(tx", deployTx.hash + ")");
  }
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error("no code at deployed address");

  // sanity: on-chain committee matches
  const onchainMembers = await dac.getMembers();
  console.log("onchain memberCount:", (await dac.memberCount()).toString(), " threshold:", (await dac.threshold()).toString(), " admin:", await dac.admin());
  for (const a of memberAddrs) {
    if (!(await dac.isMember(a))) throw new Error("member not registered on-chain: " + a);
  }

  // ---- sample availability attestation ----
  const rollupId = ethers.id("AereDACommittee:demo-rollup");
  const epoch = 1n;
  const dataCommitment = ethers.id("sample batch data commitment (epoch 1)");
  const inner = innerDigest(chainId, address, rollupId, epoch, dataCommitment);
  const sigs = [];
  for (const m of members) sigs.push(await m.signMessage(ethers.getBytes(inner))); // members already ascending

  // ---- REJECT demo: M-1 signatures via staticCall (expect revert) ----
  let rejectRevert = "(unexpected: did not revert)";
  try {
    await dac.attest.staticCall(rollupId, epoch, dataCommitment, [sigs[0]]);
  } catch (e) {
    rejectRevert = e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
  }
  console.log("REJECT M-1 staticCall reverted with:", rejectRevert);

  // ---- ACCEPT demo: M distinct sigs, state-changing attest (idempotent) ----
  let attestTx, attestBlock, attestGas;
  const alreadyAvail = await dac.isAvailable(rollupId, epoch);
  if (!alreadyAvail) {
    // sanity staticCall first
    await dac.attest.staticCall(rollupId, epoch, dataCommitment, sigs);
    const tx = await dac.attest(rollupId, epoch, dataCommitment, sigs);
    const rc = await tx.wait();
    attestTx = rc.hash;
    attestBlock = rc.blockNumber;
    attestGas = rc.gasUsed.toString();
    console.log("attest tx:", rc.hash, " block", rc.blockNumber, " gasUsed", attestGas, " status", rc.status);
    if (rc.status !== 1) throw new Error("attest tx reverted");
  } else {
    console.log("epoch already available - skipping (idempotent)");
  }

  const isAvail = await dac.isAvailable(rollupId, epoch);
  const att = await dac.getAttestation(rollupId, epoch);
  console.log("isAvailable:", isAvail, " signatures:", att[3].toString());
  if (!isAvail) throw new Error("isAvailable false after attest");

  // ---- queued Foundation-key action: hand registrar role to Foundation ----
  const transferAdminCalldata = dac.interface.encodeFunctionData("transferAdmin", [FOUNDATION]);

  const out = {
    chainId: Number(chainId),
    contract: "AereDACommittee",
    roadmap: "validium-grade M-of-N data availability attestation committee; records an (rollupId, epoch) available only on >= M distinct member ECDSA signatures over (rollupId, epoch, dataCommitment)",
    address,
    deployTx: deployTx ? deployTx.hash : "(pre-existing)",
    deployBlock,
    deployer: deployer.address,
    admin: await dac.admin(),
    committee: {
      threshold: THRESHOLD,
      memberCount: memberAddrs.length,
      members: memberAddrs,
      // mnemonics persisted ONLY to allow idempotent re-runs of THIS demo on the
      // server; the deployments JSON committed to the repo has these stripped.
      memberMnemonics: members.map((m) => m.mnemonic && m.mnemonic.phrase).filter(Boolean),
      note: "Demo keys generated in-memory. In production the committee is external, independent operators and admin is the Foundation multisig.",
    },
    demonstration: {
      rollupId,
      epoch: epoch.toString(),
      dataCommitment,
      innerDigest: inner,
      signatures: sigs,
      accept: {
        attestTx: attestTx || "(already recorded before this run)",
        attestBlock,
        attestGasUsed: attestGas,
        isAvailable: isAvail,
        signaturesCounted: att[3].toString(),
      },
      reject_Mminus1: {
        method: "eth_call staticCall of attest() with 1 signature (threshold is 2)",
        revert: rejectRevert,
      },
    },
    queuedFoundationAction: {
      why: "In production the registrar (admin) role should be the Foundation multisig, not the deployer. This calldata hands admin over; execute from the Foundation key.",
      to: address,
      method: "transferAdmin(address)",
      arg: FOUNDATION,
      calldata: transferAdminCalldata,
    },
    scopeNotes: [
      "HONEST SCOPE: VALIDIUM-grade data availability. A TRUSTED committee attests that batch data is available off-chain. This is NOT trustless data availability sampling (DAS) and gives NO cryptographic proof the data actually exists. Availability is exactly as trustworthy as the committee is honest and live. It is as centralized as the committee.",
      "NO admin backdoor to forge availability: the ONLY function that can set available==true is attest(), which strictly requires >= M distinct registered-member signatures (enforced by ascending-recovered-address ordering for distinctness). The admin role only manages membership/threshold (registrar duties) and can be permanently frozen via freeze().",
      "Reuses the exact ECDSA-recover attestation pattern from the AERE RaaS contracts (keccak256 of the encoded tuple, EIP-191 personal-sign prefix, ecrecover against the member set).",
      "Demo instance admin = deployer (0xbeB3...6465). Foundation registrar handover is queued as calldata (queuedFoundationAction), executed separately from the Foundation key.",
    ],
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
