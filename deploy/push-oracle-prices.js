// Push fresh BTC/USD and ETH/USD prices into AereOracle.
// Uses the existing registered reporter (burner key).
//
// Run: PRIVATE_KEY=<burner> npx hardhat run deploy/push-oracle-prices.js --network aere

const { ethers } = require("hardhat");

const ORACLE = "0xf0A13823A4bFa86358Fe30aaf1f44A36AcbCf399";
const ABI = [
  "function submit(bytes32 symbol, uint128 price)",
  "function getPrice(bytes32 symbol) view returns (uint128 price, uint64 timestamp, uint256 contributors)",
];

async function main() {
  const [signer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log("Reporter:", signer.address);
  console.log("ChainId :", net.chainId.toString());
  if (net.chainId !== 2800n) throw new Error("Wrong chain");
  const bal = await ethers.provider.getBalance(signer.address);
  console.log("Balance :", ethers.formatEther(bal), "AERE");
  if (bal < ethers.parseEther("0.001")) throw new Error("Reporter has no AERE for gas");

  // Fetch live prices from CoinGecko (free, no API key)
  const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum&vs_currencies=usd");
  if (!res.ok) throw new Error("CoinGecko HTTP " + res.status);
  const d = await res.json();
  const btcUsd = d.bitcoin.usd;
  const ethUsd = d.ethereum.usd;
  console.log("\nLive prices:");
  console.log("  BTC/USD =", btcUsd);
  console.log("  ETH/USD =", ethUsd);

  // Scale to 8 decimals per AereOracle.DECIMALS
  const btcScaled = BigInt(Math.round(btcUsd * 1e8));
  const ethScaled = BigInt(Math.round(ethUsd * 1e8));

  const oracle = new ethers.Contract(ORACLE, ABI, signer);

  process.stdout.write("\nSubmitting BTC/USD... ");
  const tx1 = await oracle.submit(ethers.encodeBytes32String("BTC/USD"), btcScaled);
  await tx1.wait();
  console.log("mined", tx1.hash);

  process.stdout.write("Submitting ETH/USD... ");
  const tx2 = await oracle.submit(ethers.encodeBytes32String("ETH/USD"), ethScaled);
  await tx2.wait();
  console.log("mined", tx2.hash);

  // Read back
  console.log("\nVerify (via getPrice):");
  const [bp, bt, bc] = await oracle.getPrice(ethers.encodeBytes32String("BTC/USD"));
  console.log("  BTC/USD price=$" + (Number(bp) / 1e8).toFixed(2), "@", new Date(Number(bt) * 1000).toISOString(), "(" + bc.toString() + " contributors)");
  const [ep, et, ec] = await oracle.getPrice(ethers.encodeBytes32String("ETH/USD"));
  console.log("  ETH/USD price=$" + (Number(ep) / 1e8).toFixed(2), "@", new Date(Number(et) * 1000).toISOString(), "(" + ec.toString() + " contributors)");
}

main().catch((e) => { console.error("ERR:", e.message || e); process.exit(1); });
