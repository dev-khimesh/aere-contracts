// hyperlane-v3-foundation-calldata.js
//
// Prints the EXACT calldata the Foundation multisig
// (0x0243A4f47D44b40b65D33f20329dE20D00c6f3C3) must execute to repair the
// LEGACY Hyperlane gas paymaster, plus templates for future V3 repricing.
//
// Context: the legacy AereIGP 0x61B48615F490A23945988c92835eF35fdD86E837 is
// Foundation-owned and was never configured, so quoteGasPayment(domain)
// returns 0 for every domain. Executing the configure() calls below makes the
// legacy quote path return sane nonzero values. NOTE: this does NOT add
// quoteDispatch to the legacy AereMessenger (impossible without redeploy);
// the real fix is the new AereMailboxV3 stack
// (scripts/deploy-hyperlane-mailbox-v3.js).
//
// Read-only, no chain access, pure ABI encoding.
// Run: node scripts/hyperlane-v3-foundation-calldata.js

const { ethers } = require("ethers");

const OLD_IGP = "0x61B48615F490A23945988c92835eF35fdD86E837";

// Same documented pricing model as the V3 deploy:
//   legacy fee = gasOverhead * gasPriceQuoteAere  (legacy AereIGP formula,
//   no per-message gas term), so we fold the 50k default usage into overhead
//   to make legacy quotes match V3 quotes at default gas.
const CONFIGS = [
  { name: "ethereum", domain: 1, gasOverhead: 200000n, gasPriceQuoteAere: 30n * 10n ** 9n }, // 0.006 AERE
  { name: "optimism", domain: 10, gasOverhead: 150000n, gasPriceQuoteAere: 2n * 10n ** 9n }, // 0.0003
  { name: "bsc", domain: 56, gasOverhead: 150000n, gasPriceQuoteAere: 5n * 10n ** 9n }, // 0.00075
  { name: "polygon", domain: 137, gasOverhead: 150000n, gasPriceQuoteAere: 40n * 10n ** 9n }, // 0.006
  { name: "base", domain: 8453, gasOverhead: 150000n, gasPriceQuoteAere: 2n * 10n ** 9n }, // 0.0003
  { name: "arbitrum", domain: 42161, gasOverhead: 250000n, gasPriceQuoteAere: 1n * 10n ** 9n }, // 0.00025
  { name: "sepolia", domain: 11155111, gasOverhead: 200000n, gasPriceQuoteAere: 10n * 10n ** 9n }, // 0.002
];

const iface = new ethers.Interface([
  "function configure(uint32 domain, uint256 gasOverhead, uint256 gasPriceQuoteAere)",
  "function transferOwnership(address newOwner)",
]);

console.log("FOUNDATION QUEUE — repair legacy AereIGP quoteGasPayment");
console.log("Target contract:", OLD_IGP);
console.log("One transaction per line, value = 0, from the Foundation multisig:\n");
for (const c of CONFIGS) {
  const data = iface.encodeFunctionData("configure", [c.domain, c.gasOverhead, c.gasPriceQuoteAere]);
  const fee = ethers.formatEther(c.gasOverhead * c.gasPriceQuoteAere);
  console.log(`# ${c.name} (domain ${c.domain}) -> quoteGasPayment = ${fee} AERE`);
  console.log(`to: ${OLD_IGP}`);
  console.log(`data: ${data}\n`);
}

console.log("Verification after execution (read-only, anyone):");
console.log(`  cast call ${OLD_IGP} "quoteGasPayment(uint32)(uint256)" 1 --rpc-url https://rpc.aere.network`);
console.log("  expected: 6000000000000000 (0.006 AERE)\n");

console.log("TEMPLATE — future V3 repricing (after ownership moved to Foundation):");
console.log("  target: AereIGPV3 (address in deployments/hyperlane-mailbox-v3.json)");
console.log('  function: setDestinationGasConfigs(((uint32,(uint96,uint256)))[])');
console.log("  encode with: new ethers.Interface([\"function setDestinationGasConfigs((uint32 remoteDomain,(uint96 gasOverhead,uint256 gasPriceAereWei) config)[])\"])");
