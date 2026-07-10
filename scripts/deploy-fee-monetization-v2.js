// deploy-fee-monetization-v2.js
//
// Bug-fix redeploy of AereFeeMonetization (finding #1, HIGH: fee-stream squat +
// permanent DoS). Deploys AereFeeMonetizationV2 on AERE chain 2800 and
// demonstrates on-chain that the squat hole is closed while legit flows work.
//
// V1 bug (0x6b62DC6cC974F779354c953F41b64a7aB994dd98):
//   register(contractAddr, payout) had NO check that msg.sender controls
//   contractAddr, so anyone could squat a victim contract's dev-share fee stream
//   (mint the NFT to themselves), the real dev could then NEVER register
//   ("already registered"), and there was no unregister path -> permanent DoS.
//
// V2 fix (this contract):
//   register requires msg.sender == contractAddr (self) OR
//   msg.sender == Ownable(contractAddr).owner() (try/catch; codeless target -> false),
//   plus unregister (NFT owner or FeeMon owner) + reassignPayout. Fee/claim logic
//   is byte-for-byte identical to V1.
//
// On-chain demonstration (deployer = the throwaway control-lane, owner during demo):
//   * NON-CONTROLLER reject : register(legacyOracle) reverts "FeeMon: not controller"
//     (legacyOracle is Ownable owned by the Foundation, not by the deployer)
//   * OWNER path accept      : register(OwnableProbe owned by deployer) -> tokenId
//   * SELF  path accept      : SelfRegisteringProbe.selfRegister() -> tokenId
//   * UNREGISTER + re-register: registrant clears its stream; contract re-registers clean
//   Then ownership -> Foundation.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-fee-monetization-v2.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "fee-monetization-v2.json");
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const V1 = "0x6b62DC6cC974F779354c953F41b64a7aB994dd98";
const LEGACY_ORACLE = "0xf0A13823A4bFa86358Fe30aaf1f44A36AcbCf399"; // Ownable, owner = Foundation (a contract the deployer does NOT control)

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  console.log("chainId :", chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  // ── deploy V2 (treasury = Foundation) ──
  const F = await ethers.getContractFactory("AereFeeMonetizationV2");
  const fm = await F.deploy(FOUNDATION);
  await fm.waitForDeployment();
  const address = await fm.getAddress();
  const rc = await fm.deploymentTransaction().wait();
  console.log("\nAereFeeMonetizationV2:", address, "tx", rc.hash, "status", rc.status, "block", rc.blockNumber);
  if (rc.status !== 1) throw new Error("deploy status != 1");
  const code = await ethers.provider.getCode(address);
  if (code === "0x") throw new Error("no code at V2");
  console.log("codeBytes:", (code.length - 2) / 2, " owner", await fm.owner(), " treasury", await fm.treasury());

  // ── deploy probes ──
  const OP = await ethers.getContractFactory("OwnableProbe");
  const ownableProbe = await OP.deploy(); // owner = deployer
  await ownableProbe.waitForDeployment();
  const opAddr = await ownableProbe.getAddress();
  const opRc = await ownableProbe.deploymentTransaction().wait();
  console.log("OwnableProbe:", opAddr, "owner", await ownableProbe.owner(), "tx", opRc.hash);

  const SP = await ethers.getContractFactory("SelfRegisteringProbe");
  const selfProbe = await SP.deploy();
  await selfProbe.waitForDeployment();
  const spAddr = await selfProbe.getAddress();
  const spRc = await selfProbe.deploymentTransaction().wait();
  console.log("SelfRegisteringProbe:", spAddr, "tx", spRc.hash);

  // ── (1) NON-CONTROLLER reject: deployer cannot register a Foundation-owned contract ──
  const ctrlLegacy = await fm.controlsContract(deployer.address, LEGACY_ORACLE);
  const ctrlFoundationLegacy = await fm.controlsContract(FOUNDATION, LEGACY_ORACLE);
  let squatRevert;
  try { await fm.register.staticCall(LEGACY_ORACLE, deployer.address); squatRevert = "(did NOT revert!)"; }
  catch (e) { squatRevert = revertOf(e); }
  console.log("\ncontrolsContract(deployer, legacyOracle):", ctrlLegacy, " (Foundation):", ctrlFoundationLegacy);
  console.log("register(legacyOracle) staticCall reverted:", squatRevert);
  if (ctrlLegacy !== false || squatRevert.includes("did NOT revert")) throw new Error("squat guard failed");

  // ── (2) OWNER path accept: the OwnableProbe's owner (deployer) registers it ──
  const ctrlOwner = await fm.controlsContract(deployer.address, opAddr);
  const regOwnerTx = await (await fm.register(opAddr, deployer.address)).wait();
  const ownerTokenId = await fm.tokenIdOf(opAddr);
  console.log("controlsContract(deployer, OwnableProbe):", ctrlOwner, " register tx", regOwnerTx.hash, "tokenId", ownerTokenId.toString(), "nftOwner", await fm.ownerOf(ownerTokenId));
  if (ctrlOwner !== true || ownerTokenId === 0n) throw new Error("owner-path register failed");

  // ── (3) SELF path accept: the contract registers itself ──
  const selfTx = await (await selfProbe.selfRegister(address, deployer.address)).wait();
  const selfTokenId = await fm.tokenIdOf(spAddr);
  console.log("SelfRegisteringProbe.selfRegister tx", selfTx.hash, "tokenId", selfTokenId.toString(), "nftOwner", await fm.ownerOf(selfTokenId));
  if (selfTokenId === 0n) throw new Error("self-path register failed");

  // ── (4) UNREGISTER by registrant + re-register clean ──
  const unregTx = await (await fm.unregister(opAddr)).wait();
  const afterUnregTokenId = await fm.tokenIdOf(opAddr);
  let burnedOk = false;
  try { await fm.ownerOf(ownerTokenId); } catch { burnedOk = true; }
  console.log("unregister(OwnableProbe) tx", unregTx.hash, " tokenIdOf now", afterUnregTokenId.toString(), " nftBurned", burnedOk);
  if (afterUnregTokenId !== 0n || !burnedOk) throw new Error("unregister failed");
  const reregTx = await (await fm.register(opAddr, deployer.address)).wait();
  const reTokenId = await fm.tokenIdOf(opAddr);
  console.log("re-register(OwnableProbe) tx", reregTx.hash, "new tokenId", reTokenId.toString());
  if (reTokenId === 0n) throw new Error("re-register after unregister failed");

  // ── hand ownership to Foundation ──
  const toTx = await (await fm.transferOwnership(FOUNDATION)).wait();
  console.log("transferOwnership -> Foundation tx", toTx.hash, " owner now", await fm.owner());

  const out = {
    network: "AERE mainnet",
    chainId: Number(chainId),
    contract: "AereFeeMonetizationV2",
    replaces: V1,
    replacesReason: "finding #1 HIGH: register(contractAddr,payout) had no control check -> anyone could squat a victim contract's dev-share fee stream and permanently DoS the real dev (no unregister path).",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    address,
    deployTx: rc.hash,
    deployBlock: rc.blockNumber,
    codeBytes: (code.length - 2) / 2,
    owner: await fm.owner(),
    treasury: await fm.treasury(),
    probes: {
      OwnableProbe: { address: opAddr, owner: deployer.address, deployTx: opRc.hash, note: "Ownable owned by the deployer -> exercises the owner() control path (accept)." },
      SelfRegisteringProbe: { address: spAddr, deployTx: spRc.hash, note: "Calls register(address(this),...) -> exercises the self-registration control path (accept)." },
    },
    demonstration: {
      nonController_reject: {
        victim: LEGACY_ORACLE,
        note: "legacy AereOracle is Ownable owned by the Foundation, NOT the deployer",
        controlsContract_deployer: ctrlLegacy,
        controlsContract_foundation: ctrlFoundationLegacy,
        method: "eth_call register(legacyOracle, deployer)",
        revert: squatRevert,
      },
      owner_path_accept: { target: opAddr, controlsContract: ctrlOwner, registerTx: regOwnerTx.hash, tokenId: ownerTokenId.toString() },
      self_path_accept: { target: spAddr, selfRegisterTx: selfTx.hash, tokenId: selfTokenId.toString() },
      unregister_and_reregister: { unregisterTx: unregTx.hash, tokenIdAfterUnregister: afterUnregTokenId.toString(), nftBurned: burnedOk, reRegisterTx: reregTx.hash, newTokenId: reTokenId.toString() },
      transferOwnershipTx: toTx.hash,
    },
    scopeNotes: [
      "V2 preserves permissionless monetization: any dev may register their OWN contract (self or as its Ownable owner); registration is NOT gated by the Foundation (not onlyOwner).",
      "registerBatch(...) stays onlyOwner — a trusted Foundation bootstrap for its own protocol contracts, NOT a squat vector.",
      "A contract that has renounced ownership (owner()==0) and does not self-register cannot be registered by a third party (safer than allowing a squat). It should register before renouncing, or self-register.",
      "V1 (0x6b62DC...dd98) stays on-chain (37 Foundation bootstrap registrations, 0 pending rewards, harmless). Do NOT use it for external dev registration — it can be squatted.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("SUMMARY AereFeeMonetizationV2:", address);
}

main().catch((e) => { console.error(e); process.exit(1); });
