// deploy-nav-oracle-adapter-f12.js
//
// Closes audit finding F12 (AereLendingOracle NavOracle feed = dead path).
//
// F12: AereLendingOracle (0xc0f18A567067F1B84BDf75eDEbFaDdCBb70A4C49) FeedType
//      .NavOracle calls IAereNavOracleAdapter(source).latestForAsset(bytes32),
//      but the deployed AereNavOracle (0xC8D12E44f10b03477330b35115b432750831fEBD)
//      only stores Merkle ROOTS of reserve snapshots and has NO latestForAsset,
//      so configureFeed(NavOracle) reverts. The NavOracle genuinely cannot
//      supply a per-asset lending PRICE (its leaf field is a total reserve
//      amount, not a per-unit price, and a bytes32 key can't recover a value
//      from a root anyway).
//
// HONEST FIX (audit option (a)): a purpose-built OWNER-ATTESTED per-asset RWA
//      NAV price adapter — AereNavOracleAdapter — implementing latestForAsset.
//      This is exactly the "Foundation-attested NAV ... for RWAs that don't
//      have a live market price" that AereLendingOracle's own NatSpec describes.
//      A NavOracle-type feed now points at the ADAPTER (no LendingOracle
//      redeploy needed). The LendingOracle still enforces staleness + deviation
//      on top, so the hot key cannot jump the price.
//
// DEMONSTRATION (deployer lane; the canonical LendingOracle is Foundation-owned,
//      so we use a byte-identical deployer-owned twin to prove configureFeed):
//   1. Deploy AereNavOracleAdapter(NAV_ORACLE) [provenance ref only].
//   2. Deploy a deployer-owned AereLendingOracle twin; prove eth_getCode ==
//      the canonical LendingOracle (no immutables -> logic identical).
//   3. Reproduce F12 on-chain: configureFeed(NavOracle -> raw AereNavOracle)
//      reverts on the twin (real deployed NAV oracle, no latestForAsset).
//   4. Fix: adapter.setNav(key, 1.02e18); twin.configureFeed(NavOracle ->
//      adapter) SUCCEEDS; twin.getPrice(asset) == 1.02e18.
//   5. transferOwnership(adapter) -> Foundation (price attestation must be
//      Foundation-controlled, matching the Foundation-owned LendingOracle).
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-nav-oracle-adapter-f12.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "nav-oracle-adapter-f12.json");

const FOUNDATION         = "0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3";
const NAV_ORACLE         = "0xC8D12E44f10b03477330b35115b432750831fEBD"; // AereNavOracle (reserve snapshots)
const LENDING_ORACLE     = "0xc0f18A567067F1B84BDf75eDEbFaDdCBb70A4C49"; // canonical AereLendingOracle (Foundation-owned)

const DEMO_KEY   = ethers.id("DEMO:F12-BUIDL-NAV");  // clearly-labeled demonstration asset key
const DEMO_NAV   = (102n * 10n ** 18n) / 100n;        // 1.02e18 (18-dec NAV convention)

function revertOf(e) {
  return e.shortMessage || e.reason || (e.info && e.info.error && e.info.error.message) || e.message;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("chainId :", net.chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (net.chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  // ── 1. deploy the adapter ──
  const A = await ethers.getContractFactory("AereNavOracleAdapter");
  const adapter = await A.deploy(NAV_ORACLE);
  await adapter.waitForDeployment();
  const adapterAddr = await adapter.getAddress();
  const arc = await adapter.deploymentTransaction().wait();
  console.log("\nAereNavOracleAdapter:", adapterAddr, "tx", arc.hash, "block", arc.blockNumber, "status", arc.status);
  if (arc.status !== 1) throw new Error("adapter deploy status != 1");
  const adapterCode = await ethers.provider.getCode(adapterAddr);
  if (adapterCode === "0x") throw new Error("no code at adapter");
  console.log("adapter NAV_ORACLE ref:", await adapter.NAV_ORACLE(), " owner", await adapter.owner());

  // ── 2. deployer-owned twin LendingOracle + byte-identity to canonical ──
  const LO = await ethers.getContractFactory("AereLendingOracle");
  const twin = await LO.deploy();
  await twin.waitForDeployment();
  const twinAddr = await twin.getAddress();
  const trc = await twin.deploymentTransaction().wait();
  console.log("\nAereLendingOracle twin:", twinAddr, "tx", trc.hash, "block", trc.blockNumber, "(deployer-owned)");
  const twinCode = await ethers.provider.getCode(twinAddr);
  const canonCode = await ethers.provider.getCode(LENDING_ORACLE);
  const codeIdentical = twinCode === canonCode;
  console.log("twin runtime code == canonical LendingOracle:", codeIdentical, "(", (twinCode.length - 2) / 2, "bytes )");
  if (!codeIdentical) throw new Error("twin/canonical LendingOracle code differ — cannot prove canonical behaviour");

  const asset = ethers.Wallet.createRandom().address; // stand-in RWA collateral token address

  // ── 3. reproduce F12 on-chain: NavOracle feed -> raw AereNavOracle reverts ──
  let deadPathRevert;
  try {
    await twin.configureFeed.staticCall(asset, 1, NAV_ORACLE, DEMO_KEY, 86400, 0, 18);
    deadPathRevert = "(did not revert!)";
  } catch (e) { deadPathRevert = revertOf(e); }
  console.log("\nF12 repro: configureFeed(NavOracle -> raw AereNavOracle) reverted:", deadPathRevert);
  if (deadPathRevert.includes("did not revert")) throw new Error("dead path did NOT revert — F12 premise wrong");

  // ── 4. fix: attest a NAV, then configure the NavOracle feed at the adapter ──
  const setTx = await (await adapter.setNav(DEMO_KEY, DEMO_NAV)).wait();
  const reading = await adapter.latestForAsset(DEMO_KEY);
  console.log("setNav tx:", setTx.hash, " latestForAsset ->", reading[0].toString(), "@", reading[1].toString());
  if (reading[0] !== DEMO_NAV) throw new Error("adapter NAV mismatch");

  // configureFeed now succeeds (this is the exact call that reverted in V1).
  const cfgTx = await (await twin.configureFeed(asset, 1, adapterAddr, DEMO_KEY, 86400, 500, 18)).wait();
  console.log("configureFeed(NavOracle -> adapter) tx:", cfgTx.hash, " status", cfgTx.status);
  if (cfgTx.status !== 1) throw new Error("configureFeed still reverts against the adapter");

  const price = await twin.getPrice(asset);
  const feed = await twin.feeds(asset);
  console.log("twin.getPrice(asset):", price.toString(), " feedType", feed.feedType.toString(), " source", feed.source);
  if (price !== DEMO_NAV) throw new Error("getPrice != attested NAV");
  if (feed.feedType !== 1n) throw new Error("feed is not FeedType.NavOracle");
  if (feed.source.toLowerCase() !== adapterAddr.toLowerCase()) throw new Error("feed source != adapter");

  // ── 5. hand the adapter to Foundation (price attestation must be Foundation) ──
  const toTx = await (await adapter.transferOwnership(FOUNDATION)).wait();
  console.log("\ntransferOwnership(adapter) -> Foundation tx:", toTx.hash, " owner now", await adapter.owner());
  if ((await adapter.owner()).toLowerCase() !== FOUNDATION.toLowerCase()) throw new Error("ownership transfer failed");

  // ── queued Foundation calldata (configure the NavOracle feed on the CANONICAL LO) ──
  const loIface = new ethers.Interface([
    "function configureFeed(address asset,uint8 feedType,address source,bytes32 navAssetKey,uint32 stalenessSeconds,uint16 maxDeviationBps,uint8 sourceDecimals)"
  ]);
  const exampleConfigure = loIface.encodeFunctionData("configureFeed", [
    "0x000000000000000000000000000000000000dEaD", // placeholder RWA token
    1, adapterAddr, ethers.id("BUIDL"), 2592000, 500, 18,
  ]);

  const out = {
    network: "AERE mainnet",
    chainId: Number(net.chainId),
    contract: "AereNavOracleAdapter",
    finding: "F12",
    findingSummary: "AereLendingOracle FeedType.NavOracle called latestForAsset(bytes32) on the deployed AereNavOracle, which only stores Merkle reserve-snapshot roots (no per-asset price, no latestForAsset) -> configureFeed(NavOracle) reverted (dead path).",
    fixApproach: "Honest option (a): purpose-built OWNER-ATTESTED per-asset RWA NAV price adapter implementing latestForAsset(bytes32). The AereNavOracle cannot supply a per-unit price (its leaf is a total reserve amount, not a price, and a bytes32 key cannot recover a value from a root), so a passthrough adapter is impossible. A NavOracle feed now points at this adapter; NO AereLendingOracle redeploy needed.",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    adapter: {
      address: adapterAddr,
      deployTx: arc.hash,
      deployBlock: arc.blockNumber,
      codeBytes: (adapterCode.length - 2) / 2,
      navOracleRef: NAV_ORACLE,
      navOracleRefNote: "Recorded for provenance ONLY (its public Merkle reserve attestations back these assets). NEVER read to derive a price.",
      finalOwner: await adapter.owner(),
    },
    demonstration: {
      twinLendingOracle: twinAddr,
      twinDeployTx: trc.hash,
      twinRuntimeCodeIdenticalToCanonical: codeIdentical,
      canonicalLendingOracle: LENDING_ORACLE,
      canonicalNote: "AereLendingOracle has no immutables/constructor args (Ownable stores owner in storage), so the deployer-owned twin's runtime bytecode is byte-identical to the Foundation-owned canonical. The demonstrated configureFeed behaviour therefore holds for the canonical.",
      f12Reproduced: {
        call: "twin.configureFeed(asset, NavOracle, rawAereNavOracle, key, 86400, 0, 18)",
        revert: deadPathRevert,
        note: "The exact dead path: the real deployed AereNavOracle has no latestForAsset(bytes32).",
      },
      f12Fixed: {
        setNavTx: setTx.hash,
        attestedKey: DEMO_KEY,
        attestedNav: DEMO_NAV.toString(),
        configureFeedTx: cfgTx.hash,
        getPrice: price.toString(),
        note: "Same configureFeed call, source = adapter -> SUCCEEDS; getPrice returns the normalised attested NAV.",
      },
      transferOwnershipTx: toTx.hash,
    },
    queuedFoundationActions: [
      "AereNavOracleAdapter.setNav(<assetKey>, <18-dec NAV>) per RWA asset (Foundation, Ledger-signed).",
      "AereLendingOracle.configureFeed(<rwaToken>, 1 (NavOracle), " + adapterAddr + ", <assetKey>, <staleness>, <maxDeviationBps>, 18) on the CANONICAL LendingOracle " + LENDING_ORACLE + ".",
      { exampleCanonicalConfigureFeedCalldata: { to: LENDING_ORACLE, calldata: exampleConfigure } },
    ],
    scopeNotes: [
      "No new token. Adapter holds no funds; it is a pure price-attestation surface.",
      "The DEMO_KEY reading (DEMO:F12-BUIDL-NAV = 1.02e18) is a demonstration entry left on the now-Foundation-owned adapter; no production feed points at it. Foundation attests real assets via setNav.",
      "F12 was LATENT (no NavOracle feed configured live; live lending feeds are ConstantOne), so nothing on-chain was broken — this makes the NavOracle feed type usable as designed.",
    ],
  };
  if (!fs.existsSync(path.dirname(OUT))) fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
  console.log("SUMMARY AereNavOracleAdapter:", adapterAddr, "(owner Foundation)");
}

main().catch((e) => { console.error(e); process.exit(1); });
