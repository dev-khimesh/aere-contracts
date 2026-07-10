// deploy-erc6551.js
//
// Deploys ERC-6551 token-bound account primitives on AERE Chain 2800 (roadmap #12):
//   1. ERC6551Registry — canonical reference registry (fixed reference contract,
//      NOT a token): deterministic CREATE2 factory for ERC-1167 account proxies.
//   2. AereTokenBoundAccount — the account implementation reusing AERE's 4337 /
//      EIP-1271 execution pattern (owner = current NFT holder).
//
// Then it MINTS one live AereNFT (permissionless, 0.01 AERE) and creates the
// bound account for it, confirming the account is deployed at the registry's
// deterministic address and that owner()/token() read back correctly on-chain.
//
// These are ACCOUNT/REGISTRY primitives, NOT fungible/currency/governance tokens.
//
// Run (from the contracts directory):
//   PRIVATE_KEY=0x<deployer> npx hardhat run scripts/deploy-erc6551.js --network aere

const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const OUT = path.join(__dirname, "..", "deployments", "erc6551-tokenbound.json");
const AERE_NFT = "0x3f9A9D9CAB005327869396C69bE226ef98039f1c";
const SALT = ethers.ZeroHash;

async function deployIfNeeded(prev, key, factoryName, args = []) {
  if (prev && prev[key] && (await ethers.provider.getCode(prev[key])) !== "0x") {
    console.log(key, "already deployed at", prev[key], "- reusing");
    return { address: prev[key], tx: null, block: null };
  }
  const F = await ethers.getContractFactory(factoryName);
  const c = await F.deploy(...args);
  await c.waitForDeployment();
  const address = await c.getAddress();
  const tx = c.deploymentTransaction();
  const rc = await tx.wait();
  console.log(key, "deployed:", address, "(tx", tx.hash + ")");
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error("no code at " + key);
  return { address, tx: tx.hash, block: rc.blockNumber };
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const chainId = net.chainId;
  console.log("chainId :", chainId.toString());
  console.log("deployer:", deployer.address);
  console.log("balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "AERE");

  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : {};

  const reg = await deployIfNeeded(prev, "registry", "ERC6551Registry");
  const impl = await deployIfNeeded(prev, "accountImplementation", "AereTokenBoundAccount");

  const registry = await ethers.getContractAt("ERC6551Registry", reg.address);

  // ---- mint a live AereNFT to back the demo account (permissionless) ----
  let tokenId = prev.boundTokenId ? BigInt(prev.boundTokenId) : undefined;
  if (tokenId === undefined) {
    const nft = await ethers.getContractAt("AereNFT", AERE_NFT);
    const fee = await nft.mintFee();
    console.log("minting AereNFT (fee", ethers.formatEther(fee), "AERE)...");
    const mtx = await nft.mint("ipfs://aere-tokenbound-demo", 0, { value: fee });
    const mrc = await mtx.wait();
    for (const log of mrc.logs) {
      try {
        const parsed = nft.interface.parseLog(log);
        if (parsed && parsed.name === "Minted") { tokenId = parsed.args[0]; break; }
      } catch (_) {}
    }
    if (tokenId === undefined) throw new Error("could not read minted tokenId");
    console.log("minted AereNFT tokenId:", tokenId.toString(), "owner:", await nft.ownerOf(tokenId));
  } else {
    console.log("reusing recorded tokenId:", tokenId.toString());
  }

  // ---- deterministic address + create the bound account ----
  const predicted = await registry.account.staticCall(impl.address, SALT, chainId, AERE_NFT, tokenId);
  console.log("predicted bound account:", predicted);

  let createTx;
  if ((await ethers.provider.getCode(predicted)) === "0x") {
    const ctx = await registry.createAccount(impl.address, SALT, chainId, AERE_NFT, tokenId);
    const crc = await ctx.wait();
    createTx = ctx.hash;
    console.log("createAccount tx:", ctx.hash, "block", crc.blockNumber);
  } else {
    console.log("bound account already deployed");
  }
  if ((await ethers.provider.getCode(predicted)) === "0x") throw new Error("bound account has no code");

  // ---- on-chain confirmation reads ----
  const acct = await ethers.getContractAt("AereTokenBoundAccount", predicted);
  const [cid, tc, tid] = await acct.token();
  const acctOwner = await acct.owner();
  const state = await acct.state();
  const is6551 = await acct.supportsInterface("0x6faff5f1");
  const isExec = await acct.supportsInterface("0x51945447");
  const is1271 = await acct.supportsInterface("0x1626ba7e");
  console.log("account.token():", cid.toString(), tc, tid.toString());
  console.log("account.owner():", acctOwner, " state:", state.toString());
  console.log("supportsInterface 6551/exec/1271:", is6551, isExec, is1271);

  if (cid !== chainId) throw new Error("token().chainId mismatch");
  if (tc.toLowerCase() !== AERE_NFT.toLowerCase()) throw new Error("token().tokenContract mismatch");
  if (tid !== tokenId) throw new Error("token().tokenId mismatch");
  if (acctOwner.toLowerCase() !== deployer.address.toLowerCase()) throw new Error("owner() != NFT holder");
  if (!is6551 || !isExec || !is1271) throw new Error("supportsInterface incomplete");

  const out = {
    chainId: Number(chainId),
    roadmap: "#12 canonical ERC-6551 token-bound accounts (account/registry primitives, NOT a token)",
    registry: reg.address,
    registryDeployTx: reg.tx || "(pre-existing)",
    accountImplementation: impl.address,
    accountImplementationDeployTx: impl.tx || "(pre-existing)",
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    demoBinding: {
      nft: AERE_NFT,
      boundTokenId: tokenId.toString(),
      salt: SALT,
      boundAccount: predicted,
      createAccountTx: createTx || "(pre-existing)",
      reads: {
        "token().chainId": cid.toString(),
        "token().tokenContract": tc,
        "token().tokenId": tid.toString(),
        "owner()": acctOwner,
        "state()": state.toString(),
        "supportsInterface(IERC6551Account 0x6faff5f1)": is6551,
        "supportsInterface(IERC6551Executable 0x51945447)": isExec,
        "supportsInterface(IERC1271 0x1626ba7e)": is1271,
      },
    },
    scopeNotes: [
      "ERC6551Registry is the verbatim canonical reference registry: a fixed reference contract with no owner/admin and no token semantics. It only CREATE2-deploys ERC-1167 account proxies at a deterministic address per (impl, salt, chainId, tokenContract, tokenId).",
      "AereTokenBoundAccount is a smart ACCOUNT (wallet) whose sole controller is ownerOf(tokenId) on the bound ERC-721. It holds native AERE + assets, signs via EIP-1271, executes CALLs (execute), and supports the ERC-4337 path via AereEntryPointV2. It mints nothing and has no supply.",
      "Neither contract is a fungible, currency, or governance token. No new token was introduced.",
      "The demo binding uses a live, permissionlessly-minted AereNFT so owner() reads a real holder on-chain.",
    ],
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log("wrote", OUT);
}

main().catch((e) => { console.error(e); process.exit(1); });
