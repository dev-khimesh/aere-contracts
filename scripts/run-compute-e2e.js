// run-compute-e2e.js
//
// Drives a GENUINE end-to-end DePIN compute job on live chain 2800 against the
// deployed AereComputeMarketV2, using the REAL reference provider daemon code
// (foundation-ops/compute-provider). Every step is a real transaction:
//
//   fund provider -> provider stakes -> requester postJob(spec)
//   -> provider daemon claimJob -> runs the real workload -> submitResult
//   -> requester re-runs the spec, verifies determinism, confirmJob -> paid.
//
// Requester is the deployer; provider is a distinct wallet deterministically
// derived from the deployer key (recoverable, nothing written to disk).
//
// Run (plain node, NOT hardhat, because we use two wallets):
//   PRIVATE_KEY=0x<deployer> node scripts/run-compute-e2e.js
//
// Writes deployments/compute-market-e2e.json with every real tx hash.

'use strict';
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { ensureRegistered, handleJob } = require('../../foundation-ops/compute-provider/index.js');
const { runWorkload, encodeResult, verifyResult } = require('../../foundation-ops/compute-provider/workload.js');

const RPC = process.env.AERE_RPC || 'https://rpc.aere.network';
const DEP = path.join(__dirname, '..', 'deployments', 'compute-market-v2.json');
const OUT = path.join(__dirname, '..', 'deployments', 'compute-market-e2e.json');

const ABI = [
  'function MIN_STAKE() view returns (uint256)',
  'function jobCount() view returns (uint256)',
  'function jobs(uint256) view returns (address requester,address provider,uint256 payment,bytes32 specHash,bytes32 resultHash,uint8 status,uint64 submittedAt)',
  'function providers(address) view returns (bool active,uint256 stake,uint32 pricePerUnit,uint32 activeJobs,string endpoint)',
  'function registerProvider(uint32 pricePerUnit,string endpoint) payable',
  'function claimJob(uint256 id)',
  'function submitResult(uint256 id,bytes result)',
  'function postJob(bytes spec) payable returns (uint256)',
  'function confirmJob(uint256 id)',
  'event JobPosted(uint256 indexed id,address indexed requester,uint256 payment,bytes32 specHash,bytes spec)',
  'event JobClaimed(uint256 indexed id,address indexed provider)',
  'event JobSubmitted(uint256 indexed id,bytes32 resultHash,bytes result)',
  'event JobPaid(uint256 indexed id,address indexed provider,uint256 payment)',
];

const PAY = ethers.parseEther(process.env.PAY || '0.02');

// Two reference workloads, each fully settled end to end.
const SPECS = [
  { task: 'keccak-chain', seed: ethers.keccak256(ethers.toUtf8Bytes('aere-compute-e2e-job-a')), iters: 2000000 },
  { task: 'matmul-mod', seed: 20260709, n: 96, mod: 2000003 },
];

async function txHash(p) { const rc = await (await p).wait(); return rc; }

async function main() {
  if (!process.env.PRIVATE_KEY) throw new Error('set PRIVATE_KEY (deployer) in env');
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true });
  const dep = JSON.parse(fs.readFileSync(DEP, 'utf8'));
  const marketAddr = dep.address;

  const requester = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  // deterministic, recoverable provider key derived from the deployer key
  const providerPk = ethers.keccak256(ethers.concat([
    ethers.getBytes(requester.privateKey), ethers.toUtf8Bytes('aere-compute-provider-v2'),
  ]));
  const prov = new ethers.Wallet(providerPk, provider);

  const market = new ethers.Contract(marketAddr, ABI, provider);
  const min = await market.MIN_STAKE();
  const net = await provider.getNetwork();

  console.log('=== AERE DePIN compute market - live e2e (chain', net.chainId.toString() + ') ===');
  console.log('market   :', marketAddr);
  console.log('requester:', requester.address, ethers.formatEther(await provider.getBalance(requester.address)), 'AERE');
  console.log('provider :', prov.address, ethers.formatEther(await provider.getBalance(prov.address)), 'AERE');
  console.log('minStake :', ethers.formatEther(min), 'AERE');

  const record = {
    chainId: Number(net.chainId), market: marketAddr, deployTx: dep.deployTx,
    requester: requester.address, provider: prov.address,
    minStakeAere: ethers.formatEther(min), jobs: [],
  };

  // 1) fund the provider wallet enough to stake + pay gas (if needed)
  const needBal = min + ethers.parseEther('0.01');
  const provBal = await provider.getBalance(prov.address);
  if (provBal < needBal) {
    const top = needBal - provBal;
    console.log(`\n[fund] sending ${ethers.formatEther(top)} AERE to provider ...`);
    const rc = await (await requester.sendTransaction({ to: prov.address, value: top })).wait();
    console.log('[fund] tx', rc.hash, 'block', rc.blockNumber);
    record.fundTx = rc.hash;
  } else {
    console.log('\n[fund] provider already funded');
  }

  // 2) provider stakes (real daemon function)
  const registerTx = await ensureRegistered(market, prov);
  if (registerTx) record.registerTx = registerTx;

  // 3..N per job: post -> claim/run/submit (daemon) -> verify -> confirm
  for (const spec of SPECS) {
    console.log(`\n----- job: ${spec.task} -----`);
    const specBytes = ethers.hexlify(ethers.toUtf8Bytes(JSON.stringify(spec)));

    // requester posts
    const postRc = await (await market.connect(requester).postJob(specBytes, { value: PAY })).wait();
    // derive the job id from the JobPosted event
    const posted = postRc.logs.map(l => { try { return market.interface.parseLog(l); } catch { return null; } })
      .find(p => p && p.name === 'JobPosted');
    const id = posted.args.id;
    console.log('[post]  job', id.toString(), 'tx', postRc.hash, 'block', postRc.blockNumber);

    // provider daemon claims + runs + submits (REAL daemon code path)
    const res = await handleJob(market, prov, id, specBytes);
    if (!res) throw new Error(`daemon did not handle job ${id}`);

    // requester independently reads the submitted result FROM CHAIN and re-runs
    const j = await market.jobs(id);
    const subEv = (await market.queryFilter(market.filters.JobSubmitted(id), postRc.blockNumber, 'latest'))[0];
    const submittedBytes = subEv.args.result;
    const check = verifyResult(spec, submittedBytes);
    console.log('[verify] on-chain resultHash', j.resultHash);
    console.log('[verify] local re-run  hash', check.expectedHash, check.ok ? 'MATCH' : 'MISMATCH');
    if (!check.ok || j.resultHash !== check.expectedHash) {
      throw new Error(`determinism check failed for job ${id} - would dispute, not confirm`);
    }

    // requester accepts -> provider paid
    const provBefore = await provider.getBalance(prov.address);
    const confRc = await (await market.connect(requester).confirmJob(id)).wait();
    const paidEv = (await market.queryFilter(market.filters.JobPaid(id), confRc.blockNumber, confRc.blockNumber))[0];
    console.log('[confirm] tx', confRc.hash, 'block', confRc.blockNumber, '-> paid', ethers.formatEther(paidEv.args.payment), 'AERE');

    const finalJob = await market.jobs(id);
    record.jobs.push({
      id: id.toString(),
      task: spec.task,
      spec,
      specHash: j.specHash,
      paymentAere: ethers.formatEther(PAY),
      resultDigest: res.result.digest,
      resultBytes: submittedBytes,
      resultHash: j.resultHash,
      determinismVerified: check.ok,
      finalStatus: Number(finalJob.status), // 5 = Paid
      txs: {
        post: postRc.hash,
        claim: res.claimTx,
        submit: res.submitTx,
        confirm: confRc.hash,
        paidEventTx: paidEv.transactionHash,
      },
    });
  }

  record.completedAt = new Date().toISOString();
  record.note =
    'Genuine end-to-end DePIN compute settlements on chain 2800. Requester escrows native AERE; ' +
    'the reference provider daemon (foundation-ops/compute-provider) claims, runs the real deterministic ' +
    'workload, and submits the result; the requester re-runs the on-chain spec, verifies keccak256(result) ' +
    'matches the on-chain anchor, and releases payment. The RAIL is operational; large-scale GPU supply is adoption-gated.';
  fs.writeFileSync(OUT, JSON.stringify(record, null, 2));
  console.log('\nwrote', OUT);
  console.log('\nSUMMARY');
  for (const jb of record.jobs) {
    console.log(`  job ${jb.id} (${jb.task}) status=${jb.finalStatus} post=${jb.txs.post} claim=${jb.txs.claim} submit=${jb.txs.submit} confirm=${jb.txs.confirm}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
