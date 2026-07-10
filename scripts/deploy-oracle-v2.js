// deploy-oracle-v2.js
//
// Bug-fix redeploy of the legacy AereOracle (finding #11: single fresh reporter
// controls the median). Deploys AereOracleV2 on AERE chain 2800 and demonstrates
// on-chain that the quorum-staleness guard blocks a below-quorum feed while a
// real 3-reporter median works and no single reporter can swing it.
//
// V1 bug (0xf0A13823A4bFa86358Fe30aaf1f44A36AcbCf399):
//   getPrice returned the median even with contributors == 1; the live V1 runs at
//   reporterCount == 1, and V1 has NO on-chain minimum-quorum setter to raise.
//
// V2 fix (this contract):
//   getPrice reverts InsufficientQuorum unless >= minContributors reporters are
//   BOTH authorized AND fresh. minContributors is owner-configurable, floored at
//   1, default 3. Reporter model / submit / getPrice signature are drop-in.
//
// On-chain demonstration:
//   3 funded throwaway reporters; monotonic quorum gating:
//     1 fresh  -> getPrice reverts InsufficientQuorum(1,3)
//     2 fresh  -> getPrice reverts InsufficientQuorum(2,3)
//     3 fresh  -> median returned (contributors 3)
//   then one reporter posts a wild outlier -> median barely moves (can't swing it).
//   Then ownership -> Foundation.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-oracle-v2.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "oracle-v2.json");
const FOUNDATION = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const V1 = "0xf0A13823A4bFa86358Fe30aaf1f44A36AcbCf399";
const ADAPTER = "0xb28A23dc177794DEC2Cacd2738fCc6c5C1Fc4Fe6";       // AereOracleAdapter (reads legacy as fallback; setLegacy is onlyOwner=Foundation)
const PAYMASTER_V2 = "0x217f56a5b0C7f35abe4D2fff924A6c13B85d7243";  // AereTokenPaymasterV2 (oracle ref immutable)
const PAYMASTER_V1 = "0xEb6e2Eb24e597C85392DdCD68a1F9b654FffdcB2";  // deprecated
const MIN_CONTRIBUTORS = 3;

const SYM = ethers.encodeBytes32String("AERE/USD");

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}

async function getPriceOrRevert(o) {
  try {
    const [price, ts, contributors] = await o.getPrice(SYM);
    return { ok: true, price: price.toString(), ts: ts.toString(), contributors: contributors.toString() };
  } catch (e) {
    return { ok: false, revert: revertOf(e) };
  }
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  console.log("chainId :", chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  // ── deploy V2 ──
  const O = await ethers.getContractFactory("AereOracleV2");
  const o = await O.deploy(MIN_CONTRIBUTORS);
  await o.waitForDeployment();
  const address = await o.getAddress();
  const rc = await o.deploymentTransaction().wait();
  console.log("\nAereOracleV2:", address, "tx", rc.hash, "status", rc.status, "block", rc.blockNumber);
  if (rc.status !== 1) throw new Error("deploy status != 1");
  const code = await ethers.provider.getCode(address);
  if (code === "0x") throw new Error("no code at V2");
  console.log("codeBytes:", (code.length - 2) / 2, " owner", await o.owner(), " minContributors", (await o.minContributors()).toString());

  // ── 3 funded throwaway reporters ──
  const reporters = [ethers.Wallet.createRandom().connect(ethers.provider),
                     ethers.Wallet.createRandom().connect(ethers.provider),
                     ethers.Wallet.createRandom().connect(ethers.provider)];
  const fundTxs = [];
  for (const r of reporters) {
    const t = await deployer.sendTransaction({ to: r.address, value: ethers.parseEther("0.05") });
    await t.wait();
    fundTxs.push(t.hash);
  }
  console.log("funded reporters:", reporters.map(r => r.address).join(", "));
  for (const r of reporters) { const t = await (await o.addReporter(r.address)).wait(); console.log("  addReporter", r.address, "tx", t.hash); }

  // ── monotonic quorum gating ──
  const prices = [100n * 10n ** 8n, 101n * 10n ** 8n, 99n * 10n ** 8n];
  const submitTxs = [];
  const steps = [];

  let s1 = await (await o.connect(reporters[0]).submit(SYM, prices[0])).wait(); submitTxs.push(s1.hash);
  const after1 = await getPriceOrRevert(o);
  console.log("1 fresh -> getPrice:", JSON.stringify(after1));
  steps.push({ freshReporters: 1, getPrice: after1 });
  if (after1.ok) throw new Error("expected revert at 1 fresh");

  let s2 = await (await o.connect(reporters[1]).submit(SYM, prices[1])).wait(); submitTxs.push(s2.hash);
  const after2 = await getPriceOrRevert(o);
  console.log("2 fresh -> getPrice:", JSON.stringify(after2));
  steps.push({ freshReporters: 2, getPrice: after2 });
  if (after2.ok) throw new Error("expected revert at 2 fresh");

  let s3 = await (await o.connect(reporters[2]).submit(SYM, prices[2])).wait(); submitTxs.push(s3.hash);
  const after3 = await getPriceOrRevert(o);
  console.log("3 fresh -> getPrice:", JSON.stringify(after3));
  steps.push({ freshReporters: 3, getPrice: after3 });
  if (!after3.ok || after3.contributors !== "3") throw new Error("expected median at 3 fresh");
  if (after3.price !== (100n * 10n ** 8n).toString()) throw new Error("median != 100e8");

  // ── single reporter cannot swing the median ──
  const wild = 500000n * 10n ** 8n;
  const swingTx = await (await o.connect(reporters[0]).submit(SYM, wild)).wait();
  const afterWild = await getPriceOrRevert(o);
  console.log("r0 posts", wild.toString(), "(outlier) -> getPrice:", JSON.stringify(afterWild));
  // median of (500000, 101, 99) = 101e8 — the outlier is ignored by the median.
  if (!afterWild.ok || afterWild.price !== (101n * 10n ** 8n).toString()) throw new Error("median unexpectedly swung");

  // ── hand ownership to Foundation ──
  const toTx = await (await o.transferOwnership(FOUNDATION)).wait();
  console.log("transferOwnership -> Foundation tx", toTx.hash, " owner now", await o.owner());

  // ── queued Foundation actions (calldata) ──
  const adapterIface = new ethers.Interface(["function setLegacy(address)"]);
  const setLegacyCalldata = adapterIface.encodeFunctionData("setLegacy", [address]);

  const out = {
    network: "AERE mainnet",
    chainId: Number(chainId),
    contract: "AereOracleV2",
    replaces: V1,
    replacesReason: "finding #11: legacy AereOracle.getPrice returned the median with contributors==1, so a single fresh reporter (others stale) fully controlled the price. It runs live at reporterCount==1 and has no on-chain minimum-quorum setter.",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    address,
    deployTx: rc.hash,
    deployBlock: rc.blockNumber,
    codeBytes: (code.length - 2) / 2,
    owner: await o.owner(),
    minContributors: MIN_CONTRIBUTORS,
    reporters: reporters.map(r => r.address),
    reporterMnemonics: reporters.map(r => r.mnemonic && r.mnemonic.phrase).filter(Boolean),
    fundTxs,
    submitTxs,
    demonstration: {
      note: "Monotonic quorum gating on AERE/USD (100,101,99 e8). The quorum-staleness guard requires >= minContributors FRESH reporters.",
      steps,
      singleReporterCannotSwing: { outlierPosted: wild.toString(), getPriceAfter: afterWild, comment: "median of (500000,101,99)e8 = 101e8; the outlier is ignored." },
      transferOwnershipTx: toTx.hash,
    },
    consumersReadingLegacy: {
      AereOracleAdapter: {
        address: ADAPTER,
        howItReads: "quote()/priceOf() fall back to legacy.getPrice(symbol) for any symbol with no registered Pyth feed. On-chain: no Pyth feeds registered for AERE/USD, BTC/USD, ETH/USD -> it ALWAYS reads legacy for these.",
        repoint: "REPOINTABLE by Foundation via setLegacy(AereOracleV2). owner = Foundation.",
        queuedCalldata: { to: ADAPTER, method: "setLegacy(address)", arg: address, calldata: setLegacyCalldata },
      },
      AereTokenPaymasterV2: {
        address: PAYMASTER_V2,
        howItReads: "reads legacy for AERE/USD (has a fallbackAereUsd if the read reverts) and for each whitelisted token's price (currently NO tokens whitelisted). oracle ref is set in the constructor with NO setter.",
        repoint: "IMMUTABLE oracle ref -> cannot be repointed in place. Repointing requires deploying a new paymaster (V3) pointing at AereOracleV2. QUEUED, do NOT do here.",
      },
      AereTokenPaymaster_v1: { address: PAYMASTER_V1, note: "deprecated (finding: withdrawToken); also immutable oracle ref -> ignore, do not repoint." },
    },
    repointPreconditions: [
      "AereOracleV2.getPrice reverts InsufficientQuorum until >= minContributors reporters are fresh. Before repointing ANY consumer, the Foundation must run >= minContributors independently-operated reporters (or call setMinContributors to match its real reporter count) AND keep them fresh, otherwise reads revert.",
      "The legacy V1 currently has exactly ONE reporter (the deployer/bootstrap key). Do not repoint until a real reporter set exists.",
    ],
    scopeNotes: [
      "AereOracleV2 owner = Foundation. The 3 reporters here are THROWAWAY demo keys; the Foundation should removeReporter them and addReporter its production reporters before going live.",
      "V1 (0xf0A138...F399) stays on-chain (BTC/USD + ETH/USD live at contributors==1). It remains the address every current consumer reads until the Foundation repoints them per above.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("SUMMARY AereOracleV2:", address);
}

main().catch((e) => { console.error(e); process.exit(1); });
