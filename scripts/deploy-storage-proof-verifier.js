// deploy-storage-proof-verifier.js
//
// Deploys AereStorageProofVerifier on AERE mainnet (chain 2800): the zk
// storage-proof coprocessor primitive. It anchors SP1 zkVM Groth16 proofs that,
// at a GIVEN state root R, an account A's storage slot S held value V, verified
// through the live SP1VerifierGateway (routes by proof selector to the versioned
// verifier).
//
// Immutable, no owner: SP1_VERIFIER + PROGRAM_VKEY are fixed at deploy; anyone
// may submit a valid proof.
//
// Constructor args (fixed):
//   SP1_VERIFIER = 0x9ca479C8c52C0EbB4599319a36a5a017BCC70628 (SP1VerifierGateway, v6.1.0 groth16 selector 0x4388a21c)
//   PROGRAM_VKEY = 0x0015e599f5115a444c6ee141dbebabd03581e8b97c971c74c6224b703d8eb659 (aere-storage-proof-program guest ELF)
//
// HONEST SCOPE: proves value V vs the GIVEN stateRoot; canonicity of that
// stateRoot is the caller's responsibility (recent BLOCKHASH ~256 / EIP-2935
// ~8191 / a block-hash-anchor oracle for older blocks, a separate follow-on).
//
// Run (from the contracts directory):
//   PRIVATE_KEY=$AGENT_PRIVATE_KEY npx hardhat run scripts/deploy-storage-proof-verifier.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const SP1_VERIFIER = "0x9ca479C8c52C0EbB4599319a36a5a017BCC70628";
const PROGRAM_VKEY  = "0x0015e599f5115a444c6ee141dbebabd03581e8b97c971c74c6224b703d8eb659";
const OUT = path.join(__dirname, "..", "deployments", "storage-proof-verifier.json");

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  console.log("chainId :", chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");
  if (chainId !== 2800n) throw new Error("wrong chain, expected 2800");

  const F = await ethers.getContractFactory("AereStorageProofVerifier");
  const c = await F.deploy(SP1_VERIFIER, PROGRAM_VKEY);
  await c.waitForDeployment();
  const address = await c.getAddress();
  const rc = await c.deploymentTransaction().wait();
  console.log("\nAereStorageProofVerifier:", address);
  console.log("deployTx:", rc.hash, "status", rc.status, "block", rc.blockNumber, "gasUsed", rc.gasUsed.toString());
  if (rc.status !== 1) throw new Error("deploy status != 1");

  const code = await ethers.provider.getCode(address);
  if (code === "0x") throw new Error("no code at deployed address");
  const onVerifier = await c.SP1_VERIFIER();
  const onVkey = await c.PROGRAM_VKEY();
  console.log("codeBytes   :", (code.length - 2) / 2);
  console.log("SP1_VERIFIER:", onVerifier, onVerifier.toLowerCase() === SP1_VERIFIER.toLowerCase() ? "OK" : "MISMATCH");
  console.log("PROGRAM_VKEY:", onVkey, onVkey.toLowerCase() === PROGRAM_VKEY.toLowerCase() ? "OK" : "MISMATCH");
  if (onVerifier.toLowerCase() !== SP1_VERIFIER.toLowerCase()) throw new Error("SP1_VERIFIER mismatch");
  if (onVkey.toLowerCase() !== PROGRAM_VKEY.toLowerCase()) throw new Error("PROGRAM_VKEY mismatch");

  const out = {
    chainId: 2800,
    contract: "AereStorageProofVerifier",
    role: "zk storage-proof coprocessor primitive (SP1 Groth16 via SP1VerifierGateway)",
    address,
    sp1Verifier: SP1_VERIFIER,
    sp1VerifierVersion: "v6.1.0 (groth16 selector 0x4388a21c), gateway routes by selector",
    programVKey: PROGRAM_VKEY,
    owner: "none (immutable, no admin)",
    deployer: deployer.address,
    deployTx: rc.hash,
    deployBlock: rc.blockNumber,
    gasUsed: rc.gasUsed.toString(),
    honestScope:
      "Proves value V is the content of slot S of account A in the trie whose root is the GIVEN stateRoot. " +
      "It does NOT establish that stateRoot is the canonical root of blockNumber; blockNumber is metadata. " +
      "Canonicity is the caller's responsibility: derive stateRoot from a recent BLOCKHASH (~256 blocks) or " +
      "EIP-2935 history storage (~8191 blocks), or a dedicated block-hash-anchor oracle for older blocks " +
      "(a separate follow-on, NOT included here). submitProofWithExpectedRoot moves the canonicity check to the call site.",
    submitFunctions: {
      submitProof: "submitProof(bytes publicValues, bytes proof) -> records (blockNumber,account,slot) => {stateRoot,value}",
      submitProofWithExpectedRoot: "submitProofWithExpectedRoot(bytes publicValues, bytes proof, bytes32 expectedStateRoot) -> same, reverts unless proof's stateRoot == expectedStateRoot",
      verify: "verify(bytes publicValues, bytes proof) view -> (blockNumber,stateRoot,account,slot,value); records nothing",
      getProven: "getProven(uint256 blockNumber, address account, bytes32 slot) view -> (bool exists, bytes32 stateRoot, bytes32 value, uint64 at)"
    },
    deployedAt: new Date().toISOString()
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("\nwrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
