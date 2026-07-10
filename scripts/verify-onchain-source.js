#!/usr/bin/env node
/**
 * AERE Network - real on-chain source verification (Sourcify-style).
 *
 * Given a deployed contract address and its Hardhat build artifact, this tool:
 *   1. fetches the on-chain runtime bytecode via eth_getCode,
 *   2. recompiled runtime bytecode is read from the local artifact (deployedBytecode),
 *   3. masks constructor immutables and library link references (from build-info),
 *   4. parses the trailing CBOR metadata of BOTH (ipfs/bzzr hash + solc version),
 *   5. classifies the result honestly as:
 *        - "full"    : masked on-chain bytecode is byte-identical to the compiled
 *                      bytecode, INCLUDING the embedded metadata hash. This proves
 *                      the exact source + compiler settings were deployed.
 *        - "partial" : the executable code matches but the trailing metadata hash
 *                      differs. Functionally the deployed source, but recompiled
 *                      with slightly different metadata (source paths / comments /
 *                      compiler build), so it is not a bit-perfect match.
 *        - "nomatch" : the executable code itself differs. Not this source.
 *
 * This is a bytecode-and-metadata match, the same technique Sourcify uses. It does
 * NOT re-run the compiler. Zero external dependencies (node https + fs only) so it
 * runs with no npm install.
 *
 * Usage:
 *   node scripts/verify-onchain-source.js                 # verify the full registry, write manifest
 *   node scripts/verify-onchain-source.js --rpc https://rpc.aere.network
 *   node scripts/verify-onchain-source.js --out ../../blocky-chain-forge/public/verified-contracts.json
 *   node scripts/verify-onchain-source.js --address 0x.. --artifact artifacts/.../Foo.json --name Foo
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const CONTRACTS_ROOT = path.resolve(__dirname, '..');

// --------------------------------------------------------------------------
// CLI args
// --------------------------------------------------------------------------
function parseArgs(argv) {
  const a = { rpc: 'https://rpc.aere.network', out: null, address: null, artifact: null, name: null };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--rpc') a.rpc = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--address') a.address = argv[++i];
    else if (k === '--artifact') a.artifact = argv[++i];
    else if (k === '--name') a.name = argv[++i];
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

// --------------------------------------------------------------------------
// Minimal JSON-RPC (no deps)
// --------------------------------------------------------------------------
function rpcCall(rpcUrl, method, params) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const u = new URL(rpcUrl);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          try {
            const j = JSON.parse(d);
            if (j.error) return reject(new Error(method + ' rpc error: ' + JSON.stringify(j.error)));
            resolve(j.result);
          } catch (e) {
            reject(new Error(method + ' bad response: ' + d.slice(0, 200)));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error(method + ' timeout')));
    req.write(body);
    req.end();
  });
}

// --------------------------------------------------------------------------
// Hex helpers (all hex handled lowercase, no 0x)
// --------------------------------------------------------------------------
const strip0x = (h) => (h && h.startsWith('0x') ? h.slice(2) : h || '').toLowerCase();
const hexBytesLen = (h) => strip0x(h).length / 2;

// Zero a byte range [startByte, startByte+lenBytes) inside a hex string (in place, returns new string).
function maskRange(hex, startByte, lenBytes) {
  const s = startByte * 2;
  const e = (startByte + lenBytes) * 2;
  if (e > hex.length) return hex; // out of range, leave as-is
  return hex.slice(0, s) + '0'.repeat(e - s) + hex.slice(e);
}

// --------------------------------------------------------------------------
// Minimal CBOR decode for solc metadata trailer.
// Handles: maps, text strings, byte strings, bool. Enough for {ipfs|bzzr0|bzzr1, solc, experimental}.
// --------------------------------------------------------------------------
function decodeCborMetadata(bytes) {
  // bytes: Buffer of the CBOR map only
  let p = 0;
  function readLen(minor) {
    if (minor < 24) return minor;
    if (minor === 24) return bytes[p++];
    if (minor === 25) {
      const v = (bytes[p] << 8) | bytes[p + 1];
      p += 2;
      return v;
    }
    throw new Error('cbor len form ' + minor + ' unsupported');
  }
  function readItem() {
    const ib = bytes[p++];
    const major = ib >> 5;
    const minor = ib & 0x1f;
    if (major === 5) {
      // map
      const n = readLen(minor);
      const obj = {};
      for (let i = 0; i < n; i++) {
        const key = readItem();
        const val = readItem();
        obj[key] = val;
      }
      return obj;
    }
    if (major === 3) {
      // text string
      const n = readLen(minor);
      const s = bytes.slice(p, p + n).toString('utf8');
      p += n;
      return s;
    }
    if (major === 2) {
      // byte string
      const n = readLen(minor);
      const b = bytes.slice(p, p + n).toString('hex');
      p += n;
      return b;
    }
    if (major === 7) {
      if (minor === 20) return false;
      if (minor === 21) return true;
      if (minor === 22) return null;
      throw new Error('cbor simple ' + minor + ' unsupported');
    }
    if (major === 0) return readLen(minor); // unsigned int
    throw new Error('cbor major ' + major + ' unsupported');
  }
  return readItem();
}

// Extract auxdata (CBOR metadata trailer) info from a runtime bytecode hex string.
// Returns { present, auxStartByte, totalBytes, hashType, metadataHash, solcVersion, raw }.
function extractAuxdata(hex) {
  const totalBytes = hex.length / 2;
  if (totalBytes < 4) return { present: false, auxStartByte: totalBytes, totalBytes };
  // last 2 bytes = length of CBOR block (excluding these 2 length bytes)
  const lenHex = hex.slice(-4);
  const cborLen = parseInt(lenHex, 16);
  if (!Number.isFinite(cborLen) || cborLen <= 0 || cborLen + 2 > totalBytes) {
    return { present: false, auxStartByte: totalBytes, totalBytes };
  }
  const auxdataBytes = cborLen + 2;
  const auxStartByte = totalBytes - auxdataBytes;
  const cborHex = hex.slice(auxStartByte * 2, (totalBytes - 2) * 2);
  let meta = null;
  try {
    meta = decodeCborMetadata(Buffer.from(cborHex, 'hex'));
  } catch (e) {
    return { present: false, auxStartByte: totalBytes, totalBytes, decodeError: e.message };
  }
  let hashType = null, metadataHash = null;
  if (meta.ipfs) {
    hashType = 'ipfs';
    // ipfs value is a multihash: 0x1220 (sha2-256, 32 bytes) prefix + 32-byte digest
    metadataHash = meta.ipfs.startsWith('1220') ? meta.ipfs.slice(4) : meta.ipfs;
  } else if (meta.bzzr1) {
    hashType = 'bzzr1';
    metadataHash = meta.bzzr1;
  } else if (meta.bzzr0) {
    hashType = 'bzzr0';
    metadataHash = meta.bzzr0;
  }
  let solcVersion = null;
  if (meta.solc && typeof meta.solc === 'string' && meta.solc.length === 6) {
    // 3 bytes -> semver
    solcVersion =
      parseInt(meta.solc.slice(0, 2), 16) + '.' + parseInt(meta.solc.slice(2, 4), 16) + '.' + parseInt(meta.solc.slice(4, 6), 16);
  }
  return {
    present: true,
    auxStartByte,
    totalBytes,
    auxdataBytes,
    hashType,
    metadataHash: metadataHash ? '0x' + metadataHash : null,
    solcVersion,
    experimental: meta.experimental === true,
    ipfsMultihash: meta.ipfs ? '0x' + meta.ipfs : null,
  };
}

// --------------------------------------------------------------------------
// Build-info loader (cache) -> immutableReferences + link refs + settings + metadata
// --------------------------------------------------------------------------
const buildInfoCache = new Map();
function loadBuildInfo(artifactAbsPath) {
  const dbgPath = artifactAbsPath.replace(/\.json$/, '.dbg.json');
  if (!fs.existsSync(dbgPath)) return null;
  const dbg = JSON.parse(fs.readFileSync(dbgPath, 'utf8'));
  const biPath = path.resolve(path.dirname(dbgPath), dbg.buildInfo);
  if (buildInfoCache.has(biPath)) return buildInfoCache.get(biPath);
  if (!fs.existsSync(biPath)) return null;
  const bi = JSON.parse(fs.readFileSync(biPath, 'utf8'));
  buildInfoCache.set(biPath, bi);
  return bi;
}

function getCompilerContext(bi, sourceName, contractName) {
  const out = { solcLongVersion: null, settings: null, immutableReferences: {}, deployedLinkReferences: {}, metadataStr: null };
  if (!bi) return out;
  out.solcLongVersion = bi.solcLongVersion || bi.solcVersion || null;
  out.settings = bi.input && bi.input.settings ? bi.input.settings : null;
  const c = bi.output && bi.output.contracts && bi.output.contracts[sourceName] && bi.output.contracts[sourceName][contractName];
  if (c) {
    if (c.evm && c.evm.deployedBytecode) {
      out.immutableReferences = c.evm.deployedBytecode.immutableReferences || {};
      out.deployedLinkReferences = c.evm.deployedBytecode.linkReferences || {};
    }
    out.metadataStr = c.metadata || null;
  }
  return out;
}

// --------------------------------------------------------------------------
// Core comparison
// --------------------------------------------------------------------------
function applyImmutableMask(hex, immutableReferences) {
  let masked = hex;
  const ranges = [];
  for (const astId of Object.keys(immutableReferences || {})) {
    for (const ref of immutableReferences[astId]) {
      masked = maskRange(masked, ref.start, ref.length);
      ranges.push({ start: ref.start, length: ref.length });
    }
  }
  return { masked, ranges };
}

function applyLinkMask(hex, deployedLinkReferences) {
  // deployedLinkReferences: { "sourceFile": { "LibName": [{start,length}] } }
  let masked = hex;
  const ranges = [];
  for (const src of Object.keys(deployedLinkReferences || {})) {
    for (const lib of Object.keys(deployedLinkReferences[src])) {
      for (const ref of deployedLinkReferences[src][lib]) {
        masked = maskRange(masked, ref.start, ref.length);
        ranges.push({ lib, start: ref.start, length: ref.length });
      }
    }
  }
  return { masked, ranges };
}

async function verifyOne(rpcUrl, entry) {
  const artifactAbs = path.resolve(CONTRACTS_ROOT, entry.artifact);
  const result = {
    name: entry.name,
    address: entry.address,
    artifact: entry.artifact.split(path.sep).join('/'),
  };
  if (!fs.existsSync(artifactAbs)) {
    return Object.assign(result, { match: 'error', reason: 'artifact not found: ' + entry.artifact });
  }
  const art = JSON.parse(fs.readFileSync(artifactAbs, 'utf8'));
  result.contractName = art.contractName;
  result.sourceName = art.sourceName;

  const compiled = strip0x(art.deployedBytecode);
  if (!compiled || compiled.length < 4) {
    return Object.assign(result, { match: 'error', reason: 'artifact has empty deployedBytecode (abstract/interface?)' });
  }

  // On-chain code
  let onchainRaw;
  try {
    onchainRaw = await rpcCall(rpcUrl, 'eth_getCode', [entry.address, 'latest']);
  } catch (e) {
    return Object.assign(result, { match: 'error', reason: 'eth_getCode failed: ' + e.message });
  }
  const onchain = strip0x(onchainRaw);
  result.onchainBytes = onchain.length / 2;
  result.compiledBytes = compiled.length / 2;
  if (!onchain || onchain === '') {
    return Object.assign(result, { match: 'nomatch', reason: 'no code at address (EOA or self-destructed)' });
  }

  // Compiler context (settings + immutables + link refs + metadata)
  const bi = loadBuildInfo(artifactAbs);
  const ctx = getCompilerContext(bi, art.sourceName, art.contractName);
  result.compiler = ctx.solcLongVersion;
  if (ctx.settings) {
    result.optimizer = ctx.settings.optimizer || null;
    result.viaIR = !!ctx.settings.viaIR;
    result.evmVersion = ctx.settings.evmVersion || null;
  }
  if (ctx.metadataStr) {
    result.metadataKeccak = '0x' + require('crypto').createHash('sha256').update(ctx.metadataStr).digest('hex');
  }
  const hasImmutables = Object.keys(ctx.immutableReferences || {}).length > 0;
  const hasLinks = Object.keys(ctx.deployedLinkReferences || {}).length > 0;
  result.hasImmutables = hasImmutables;
  result.hasLibraries = hasLinks;

  // Aux metadata (both)
  const auxOn = extractAuxdata(onchain);
  const auxComp = extractAuxdata(compiled);
  result.onchainMetadataHash = auxOn.metadataHash || null;
  result.compiledMetadataHash = auxComp.metadataHash || null;
  result.metadataHashType = auxComp.hashType || auxOn.hashType || null;
  result.embeddedSolc = auxComp.solcVersion || auxOn.solcVersion || null;

  // Mask immutables + libraries in BOTH (compiled already zeroed, mask defensively)
  let mOn = onchain, mComp = compiled;
  const im1 = applyImmutableMask(mOn, ctx.immutableReferences); mOn = im1.masked;
  const im2 = applyImmutableMask(mComp, ctx.immutableReferences); mComp = im2.masked;
  const lm1 = applyLinkMask(mOn, ctx.deployedLinkReferences); mOn = lm1.masked;
  const lm2 = applyLinkMask(mComp, ctx.deployedLinkReferences); mComp = lm2.masked;
  result.immutableRanges = im1.ranges;

  // FULL match: full masked strings byte-identical (implies equal length + equal metadata hash)
  if (mOn.length === mComp.length && mOn === mComp) {
    return Object.assign(result, { match: 'full', reason: 'runtime bytecode + embedded metadata hash identical' });
  }

  // Compare code cores (strip each one's own auxdata region), immutables masked
  const coreOn = auxOn.present ? mOn.slice(0, auxOn.auxStartByte * 2) : mOn;
  const coreComp = auxComp.present ? mComp.slice(0, auxComp.auxStartByte * 2) : mComp;

  if (coreOn.length === coreComp.length && coreOn === coreComp) {
    return Object.assign(result, {
      match: 'partial',
      reason: 'executable bytecode identical; trailing metadata hash differs (recompiled with different metadata)',
    });
  }

  // Not a match. Provide a small diagnostic.
  let firstDiff = -1;
  const n = Math.min(coreOn.length, coreComp.length);
  for (let i = 0; i < n; i++) {
    if (coreOn[i] !== coreComp[i]) { firstDiff = Math.floor(i / 2); break; }
  }
  return Object.assign(result, {
    match: 'nomatch',
    reason:
      'executable bytecode differs' +
      (coreOn.length !== coreComp.length
        ? ' (length ' + coreOn.length / 2 + ' vs ' + coreComp.length / 2 + ' bytes)'
        : firstDiff >= 0
        ? ' (first differing byte at offset ' + firstDiff + ')'
        : ''),
  });
}

// --------------------------------------------------------------------------
// Registry: deployed AERE flagship + audit-pass-stack contracts.
// Each entry maps an ALREADY-DEPLOYED address to its local Hardhat artifact.
// Addresses sourced from deployments/*.json and sdk-js/src/addresses.ts.
// --------------------------------------------------------------------------
const REGISTRY = [
  // Flagship frontier cryptography (deployed 2026-07-07 .. 2026-07-09)
  { name: 'AereFalcon512Verifier', address: '0x4E8e9682329e646784fB3bd01430aA4bA54D8fFC', artifact: 'artifacts/contracts/pqc/AereFalcon512Verifier.sol/AereFalcon512Verifier.json', group: 'Post-quantum cryptography', note: 'NIST Falcon-512 lattice signature verifier, fully on-chain' },
  { name: 'AereConsensusPQCAttestor', address: '0xf3681Aa6444F79562683C26f9d5c369A479c87dD', artifact: 'artifacts/contracts/pqc/AereConsensusPQCAttestor.sol/AereConsensusPQCAttestor.json', group: 'Post-quantum cryptography', note: 'Falcon-512 post-quantum finality attestation layer (alongside QBFT)' },
  { name: 'AerePQCVerifier', address: '0x1cE2949e8cE3f1A77b178aF767a4455c08ec6F82', artifact: 'artifacts/contracts/pqc/AerePQCVerifier.sol/AerePQCVerifier.json', group: 'Post-quantum cryptography', note: 'WOTS+ hash-based post-quantum signature verifier' },
  { name: 'AereLatticeVerifier', address: '0x60c06E6A3CC201B46A16650be096C6E45424dfD9', artifact: 'artifacts/contracts/pqc/AereLatticeVerifier.sol/AereLatticeVerifier.json', group: 'Post-quantum cryptography', note: 'Lattice ring-arithmetic verification core (n=64 demo)' },

  // Zero-knowledge / verifiable ML (SP1 gateway consumers)
  { name: 'AereZKMLVerifier', address: '0xf1BF15d5018a35D21FBB4Ec868f062DF7C06783c', artifact: 'artifacts/contracts/zkverify/AereZKMLVerifier.sol/AereZKMLVerifier.json', group: 'Zero-knowledge', note: 'Private MNIST inference verifier via SP1 Groth16' },
  { name: 'AereProofAggregator', address: '0x6a260238890E740dB12b371E0C5d17a2470F84C5', artifact: 'artifacts/contracts/zkverify/AereProofAggregator.sol/AereProofAggregator.json', group: 'Zero-knowledge', note: 'Recursive SP1 proof aggregation (N inner proofs -> 1)' },
  { name: 'AereZKScreen', address: '0x3A097A459FD26aC79573aCB5adB51430e473C2f1', artifact: 'artifacts/contracts/compliance/AereZKScreen.sol/AereZKScreen.json', group: 'Zero-knowledge', note: 'v3 sanctions-screening ZK verifier (root-binding soundness fix)' },
  { name: 'AereCompliancePoolSP1Verifier', address: '0xE2D3fa91b680E835c971761ba75Fde0204AEF95E', artifact: 'artifacts/contracts/compliance/AereCompliancePoolSP1Verifier.sol/AereCompliancePoolSP1Verifier.json', group: 'Zero-knowledge', note: 'SP1 verifier binding for compliant privacy pool' },
  { name: 'AereAIProof', address: '0xFf92c669AbF4C1DAE31eBFCC017764036d9D97e6', artifact: 'artifacts/contracts/compliance/AereAIProof.sol/AereAIProof.json', group: 'Zero-knowledge', note: 'AI attestation / proof registry' },

  // Confidential compute + DePIN
  { name: 'AereConfidentialCompute', address: '0x2120350c124e4Cae2C9FfBB6E4942DB1d380c287', artifact: 'artifacts/contracts/confidential/AereConfidentialCompute.sol/AereConfidentialCompute.json', group: 'Confidential compute', note: 'Threshold-MPC (BGW / Shamir over BN254) result verifier' },
  { name: 'AereComputeMarketV2', address: '0x33E3B06A7344f0B201fdD11B18bC244c84dbca32', artifact: 'artifacts/contracts/depin/AereComputeMarketV2.sol/AereComputeMarketV2.json', group: 'DePIN', note: 'DePIN compute coordination + settlement rail V2' },
  { name: 'AereComputeMarket', address: '0xf0c8178a5d9feb0f70C5f184e79edeEDaddcF350', artifact: 'artifacts/contracts/depin/AereComputeMarket.sol/AereComputeMarket.json', group: 'DePIN', note: 'DePIN compute market V1 (kept live)' },

  // Staking flywheel
  { name: 'sAERE', address: '0xA2125bE9C6fd4196D9F94757Df18B3a2A5e650b0', artifact: 'artifacts/contracts/staking/sAERE.sol/sAERE.json', group: 'Flywheel', note: 'ERC-4626 staked-AERE receipt with 7-day drip' },
  { name: 'AereSink', address: '0x69581B86A48161b067Ff4E01544780625B231676', artifact: 'artifacts/contracts/sink/AereSink.sol/AereSink.json', group: 'Flywheel', note: 'Immutable 3-bucket fee router (burn/buyback/yield)' },
  { name: 'AereCoinbaseSplitterV2', address: '0x8C1A48eFA57b66fEE743A00E3899c29ad3Fd27b4', artifact: 'artifacts/contracts/AereCoinbaseSplitterV2.sol/AereCoinbaseSplitterV2.json', group: 'Flywheel', note: 'Block-reward splitter into fee sink' },

  // Compliance stack
  { name: 'AereCompliancePool', address: '0x79735c31F289F7A4d6Be3E02aaB70B544796D41d', artifact: 'artifacts/contracts/compliance/AereCompliancePool.sol/AereCompliancePool.json', group: 'Compliance', note: 'Sanctions-gated + Travel-Rule compliant privacy pool' },
  { name: 'AereSanctionsRegistry', address: '0xb7d235718D99560F6EA4Fc5eAea2F8a306A3Cacf', artifact: 'artifacts/contracts/compliance/AereSanctionsRegistry.sol/AereSanctionsRegistry.json', group: 'Compliance', note: 'OFAC-style Merkle sanctions registry' },
  { name: 'AereTravelRuleHashRegistry', address: '0xcF0E2e010E6e4506672019b1e570874AEeBC4c84', artifact: 'artifacts/contracts/compliance/AereTravelRuleHashRegistry.sol/AereTravelRuleHashRegistry.json', group: 'Compliance', note: 'FATF Travel-Rule hash commitments' },
  { name: 'AereForensicEventRegistry', address: '0x4a7526A068e5DDE9788f6571E4A99095b14C6fff', artifact: 'artifacts/contracts/compliance/AereForensicEventRegistry.sol/AereForensicEventRegistry.json', group: 'Compliance', note: 'Forta-style forensic event registry' },
  { name: 'ChainalysisOracleWrapper', address: '0x1B7Be82C80f368f75Cb3807B1bc05E86A498f85c', artifact: 'artifacts/contracts/compliance/ChainalysisOracleWrapper.sol/ChainalysisOracleWrapper.json', group: 'Compliance', note: 'Chainalysis-compatible sanctions oracle wrapper' },
  { name: 'AereAttestationGateway', address: '0x9bdacA8dfF39Fc688e8D3c4bbA13bCFC0580c325', artifact: 'artifacts/contracts/compliance/AereAttestationGateway.sol/AereAttestationGateway.json', group: 'Compliance', note: 'Attestation gateway' },
  { name: 'AereBestExReceipt', address: '0x3c80BD6fa0d9a2274c7fBD5943B5EC03313D92d7', artifact: 'artifacts/contracts/bestex/AereBestExReceipt.sol/AereBestExReceipt.json', group: 'Compliance', note: 'MiCA Article 78 best-execution receipts' },

  // Settlement + agentic + security
  { name: 'AereSettlementHub', address: '0x2a02fD80c16293D2B5D8a295F31D1a6E6a582c02', artifact: 'artifacts/contracts/settlement/AereSettlementHub.sol/AereSettlementHub.json', group: 'Settlement', note: 'Settlement hub into fee sink' },
  { name: 'AereStateChannels', address: '0x64488eda27fA5b55A277ac8D386E169DC78cd7b6', artifact: 'artifacts/contracts/channels/AereStateChannels.sol/AereStateChannels.json', group: 'Settlement', note: 'Bidirectional payment channels, 24h challenge' },
  { name: 'AereAgent', address: '0xE96396B4b596B3A74e4195Be12aADd5257863536', artifact: 'artifacts/contracts/agentic/AereAgent.sol/AereAgent.json', group: 'Agentic', note: 'Machine-account registry (prepaid, rate-limited)' },
  { name: 'AERE402Facilitator', address: '0xbA6e6700D629a5E3C885778a42885a944CA84E56', artifact: 'artifacts/contracts/agentic/AERE402Facilitator.sol/AERE402Facilitator.json', group: 'Agentic', note: 'x402-compatible EIP-712 payment facilitator' },
  { name: 'AereBugBountyVault', address: '0x253fDCb248649396CBDaD320F81869A570d69cD3', artifact: 'artifacts/contracts/security/AereBugBountyVault.sol/AereBugBountyVault.json', group: 'Security', note: 'Bug-bounty payout vault, 5% max' },
  { name: 'AereRaaSFactory', address: '0x8C1b0018ab8C4299a75621a4BdD3cF26971B26Cd', artifact: 'artifacts/contracts/raas/AereRaaSFactory.sol/AereRaaSFactory.json', group: 'Rollups', note: 'Permissionless rollup-as-a-service factory' },

  // Delegation + lending
  { name: 'AereDelegate7702', address: '0x5673D92080efbd0987402E9335c14200d0a5EaeF', artifact: 'artifacts/contracts/delegation/AereDelegate7702.sol/AereDelegate7702.json', group: 'Accounts', note: 'EIP-7702 delegation target' },
  { name: 'AereDelegationRegistry', address: '0x6c25c07D134713b6C2F8E19D807423f022903D63', artifact: 'artifacts/contracts/delegation/AereDelegationRegistry.sol/AereDelegationRegistry.json', group: 'Accounts', note: 'Delegation registry' },
  { name: 'AereInsuranceFund', address: '0x5Ab95C549c2A2b07913Df7edD4a16fd108B7CAAC', artifact: 'artifacts/contracts/lending/AereInsuranceFund.sol/AereInsuranceFund.json', group: 'Lending', note: 'Insurance fund, 7-day cooldown' },
  { name: 'AereNavOracle', address: '0xC8D12E44f10b03477330b35115b432750831fEBD', artifact: 'artifacts/contracts/oracles/AereNavOracle.sol/AereNavOracle.json', group: 'Lending', note: 'NAV oracle' },
  { name: 'AereLendingOracle', address: '0xc0f18A567067F1B84BDf75eDEbFaDdCBb70A4C49', artifact: 'artifacts/contracts/lending/AereLendingOracle.sol/AereLendingOracle.json', group: 'Lending', note: 'Multi-source lending price oracle' },
  { name: 'AereLendingMarket', address: '0x2C2d39dB711C0A33De04Dc74b1E22f4760FD4bb0', artifact: 'artifacts/contracts/lending/AereLendingMarket.sol/AereLendingMarket.json', group: 'Lending', note: 'Isolated sAERE/WAERE lending engine (proof market)' },
];

// --------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log('Usage: node scripts/verify-onchain-source.js [--rpc URL] [--out manifest.json]');
    console.log('       node scripts/verify-onchain-source.js --address 0x.. --artifact path --name Name [--rpc URL]');
    return;
  }

  let registry = REGISTRY;
  if (args.address && args.artifact) {
    registry = [{ name: args.name || 'AdHoc', address: args.address, artifact: args.artifact, group: 'AdHoc', note: 'ad-hoc verification' }];
  }

  // chain metadata
  let chainId = null, blockNumber = null;
  try {
    chainId = parseInt(await rpcCall(args.rpc, 'eth_chainId', []), 16);
    blockNumber = parseInt(await rpcCall(args.rpc, 'eth_blockNumber', []), 16);
  } catch (e) {
    console.error('WARN could not read chain metadata:', e.message);
  }

  console.log('AERE on-chain source verification (Sourcify-style bytecode+metadata match)');
  console.log('RPC:', args.rpc, '| chainId:', chainId, '| block:', blockNumber);
  console.log('Contracts to verify:', registry.length);
  console.log('');

  const results = [];
  for (const entry of registry) {
    let r;
    try {
      r = await verifyOne(args.rpc, entry);
    } catch (e) {
      r = { name: entry.name, address: entry.address, artifact: entry.artifact, match: 'error', reason: e.message };
    }
    r.group = entry.group;
    r.note = entry.note;
    results.push(r);
    const tag = { full: 'FULL   ', partial: 'PARTIAL', nomatch: 'NOMATCH', error: 'ERROR  ' }[r.match] || r.match;
    console.log(
      `[${tag}] ${r.name.padEnd(30)} ${r.address}  ${r.reason || ''}`
    );
  }

  const summary = {
    full: results.filter((r) => r.match === 'full').length,
    partial: results.filter((r) => r.match === 'partial').length,
    nomatch: results.filter((r) => r.match === 'nomatch').length,
    error: results.filter((r) => r.match === 'error').length,
    total: results.length,
  };

  console.log('');
  console.log('Summary:', JSON.stringify(summary));

  const manifest = {
    schema: 'aere-source-verification/1',
    method:
      'Sourcify-style bytecode-and-metadata match: on-chain eth_getCode runtime bytecode compared against the local Hardhat artifact deployedBytecode, with constructor immutables and library link references masked, and the trailing CBOR metadata hash parsed. full = code + metadata hash identical; partial = executable code identical but metadata hash differs; nomatch = executable code differs. This does not re-run the compiler.',
    generatedAt: new Date().toISOString(),
    rpc: args.rpc,
    chainId,
    blockNumber,
    compiler: 'solc 0.8.23 (see per-contract compiler field)',
    summary,
    contracts: results,
  };

  const outPath = args.out
    ? path.resolve(process.cwd(), args.out)
    : path.resolve(CONTRACTS_ROOT, 'deployments', 'source-verification-manifest.json');
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log('Manifest written:', outPath);

  return manifest;
}

if (require.main === module) {
  main().catch((e) => {
    console.error('FATAL', e);
    process.exit(1);
  });
}

module.exports = { verifyOne, extractAuxdata, decodeCborMetadata, REGISTRY };
