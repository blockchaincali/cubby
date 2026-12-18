// Deploy a Cubby vault to Stellar MAINNET, with real USDC and XLM.
//
// It never asks for your personal wallet's secret. Instead:
//   1. First run: generates an admin and an approver key, saves them to scripts/.env.mainnet,
//      and prints the admin address. Send about 12 XLM to it from your own wallet.
//   2. Second run: creates the approver account, uploads the CI-built WASM (hash checked),
//      creates the vault, sets small outflow limits for USDC and XLM, and writes
//      deployments/mainnet.json plus apps/server/.env.mainnet.
//
// Run:  cd scripts && npm run deploy:mainnet        (run it again after funding)
// RPC:  MAINNET_RPC_URL, default https://soroban-rpc.mainnet.stellar.gateway.fm
//
// Real money. The vault is unaudited: keep only small amounts in it.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pqKeypair } from "cubby-sdk";
import { fileURLToPath } from "node:url";
import {
  Address, Asset, Contract, Keypair, Networks, Operation, BASE_FEE, TransactionBuilder,
  nativeToScVal, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { chain } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(here, ".env.mainnet");
const OUT_FILE = path.join(here, "..", "deployments", "mainnet.json");
const SERVER_ENV = path.join(here, "..", "apps", "server", ".env.mainnet");
const RELEASE = "https://github.com/blockchaincali/cubby/releases/download/vault-latest";
const RPC_URL = process.env.MAINNET_RPC_URL || "https://soroban-rpc.mainnet.stellar.gateway.fm";
const NETWORK = Networks.PUBLIC;
const { server, send, classic, invoke, read } = chain({ rpcUrl: RPC_URL, passphrase: NETWORK });
const tx = (h) => `https://stellar.expert/explorer/public/tx/${h}`;
const UNIT = 10_000_000n;
const NEEDED_XLM = 10; // enough to start; the script checks each step's real cost and asks for more if needed

// Circle's USDC on Stellar mainnet.
const USDC = new Asset("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");

function loadEnv() {
  const env = {};
  if (fs.existsSync(ENV_FILE)) for (const line of fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}
const saveEnv = (env) => fs.writeFileSync(ENV_FILE, `# Cubby MAINNET keys. Real money. Never commit or share this file.\n${Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);

async function xlmBalance(pub) {
  const r = await fetch(`https://horizon.stellar.org/accounts/${pub}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Horizon returned ${r.status} for ${pub}`);
  const a = await r.json();
  return Number(a.balances.find((b) => b.asset_type === "native")?.balance ?? 0);
}

async function soroban(kp, op, what) {
  let t = new TransactionBuilder(await server.getAccount(kp.publicKey()), { fee: String(Number(BASE_FEE) * 10), networkPassphrase: NETWORK })
    .addOperation(op).setTimeout(180).build();
  t = await server.prepareTransaction(t);
  // Check the cost before sending, so a short balance gives a clear message instead of a failed transaction.
  const fee = Number(t.fee) / 1e7;
  const bal = await xlmBalance(kp.publicKey());
  const spendable = bal - 1; // the account's own minimum balance stays locked
  if (spendable < fee) {
    throw new Error(`${what} costs about ${fee.toFixed(2)} XLM but the admin can spend ${spendable.toFixed(2)}. Send about ${Math.ceil(fee - spendable + 1)} more XLM to ${kp.publicKey()} and run this again; it picks up where it stopped.`);
  }
  console.log(`    ${what}: about ${fee.toFixed(2)} XLM`);
  t.sign(kp);
  return send(t);
}

async function getWasm() {
  console.log("Downloading the vault WASM built by GitHub Actions…");
  const [w, s] = await Promise.all([fetch(`${RELEASE}/cubby_vault.wasm`), fetch(`${RELEASE}/cubby_vault.wasm.sha256`)]);
  if (!w.ok || !s.ok) throw new Error("Could not download the WASM and its hash from the vault-latest release");
  const wasm = Buffer.from(await w.arrayBuffer());
  const expected = (await s.text()).trim().split(/\s+/)[0];
  const actual = crypto.createHash("sha256").update(wasm).digest("hex");
  if (expected !== actual) throw new Error(`WASM hash mismatch: expected ${expected}, got ${actual}`);
  console.log(`  ✔ WASM hash verified (${actual.slice(0, 16)}…)`);
  return wasm;
}

async function main() {
  const env = loadEnv();
  env.VAULT_ADMIN_SECRET ||= Keypair.random().secret();
  env.VAULT_APPROVER_SECRET ||= Keypair.random().secret();
  env.PQ_SEED ||= crypto.randomBytes(32).toString("hex");
  saveEnv(env);
  const pq = pqKeypair(Buffer.from(env.PQ_SEED, "hex"));
  const admin = Keypair.fromSecret(env.VAULT_ADMIN_SECRET);
  const approver = Keypair.fromSecret(env.VAULT_APPROVER_SECRET);

  const deployment = fs.existsSync(OUT_FILE) ? JSON.parse(fs.readFileSync(OUT_FILE, "utf8")) : null;
  if (deployment?.vault && deployment.admin === admin.publicKey() && deployment.complete !== false) {
    console.log(`Already deployed: ${deployment.vault}. Delete deployments/mainnet.json to deploy again.`);
    return;
  }

  // Step 1: wait for funding.
  const bal = await xlmBalance(admin.publicKey());
  if (bal === null || bal < NEEDED_XLM) {
    console.log(`\nSend about 12 XLM (at least ${NEEDED_XLM}) to the vault admin, from your own wallet:\n\n    ${admin.publicKey()}\n`);
    console.log(bal === null ? "The account doesn't exist yet; your payment creates it." : `It holds ${bal} XLM so far.`);
    console.log("Then run `npm run deploy:mainnet` again.\n");
    return;
  }
  const latest = await server.getLatestLedger();
  if (latest.protocolVersion < 30) throw new Error(`Mainnet RPC reports protocol ${latest.protocolVersion}; Cubby needs 30+`);
  console.log(`  ✔ admin    ${admin.publicKey()} (${bal} XLM)`);

  // Step 2: approver account (it only signs, so the minimum reserve plus a little is enough).
  if ((await xlmBalance(approver.publicKey())) === null) {
    const r = await classic(admin, [Operation.createAccount({ destination: approver.publicKey(), startingBalance: "1.5" })]);
    console.log(`  ✔ approver ${approver.publicKey()}\n    ${tx(r.hash)}`);
  } else console.log(`  ✔ approver ${approver.publicKey()}`);

  // Step 3: upload and create the vault (skipped if an earlier run already created it).
  const resume = deployment?.complete === false && deployment.admin === admin.publicKey() ? deployment : null;
  const wasm = await getWasm();
  const wasmHash = crypto.createHash("sha256").update(wasm).digest();
  let uploadHash = null;
  // Don't pay twice: skip the upload if this exact code is already on mainnet.
  const already = resume ? true : await server.getContractWasmByHash(wasmHash).then(() => true, () => false);
  if (already) console.log("  ✔ WASM already on mainnet");
  else {
    uploadHash = (await soroban(admin, Operation.uploadContractWasm({ wasm }), "Uploading the contract code")).hash;
    console.log(`  ✔ WASM uploaded\n    ${tx(uploadHash)}`);
  }
  const create = resume ? { hash: resume.createTx, result: null } : await soroban(admin, Operation.createCustomContract({
    address: new Address(admin.publicKey()), wasmHash,
    constructorArgs: [nativeToScVal(admin.publicKey(), { type: "address" }), nativeToScVal(approver.publicKey(), { type: "address" })],
  }), "Creating the vault");
  const vault = resume ? resume.vault : scValToNative(create.result.returnValue);
  console.log(resume ? `  ✔ vault already created ${vault}` : `  ✔ vault created ${vault}\n    ${tx(create.hash)}`);
  // Save progress now, so a later failure never makes us pay to create a second vault.
  fs.writeFileSync(OUT_FILE, JSON.stringify({ network: "mainnet", vault, admin: admin.publicKey(), approver: approver.publicKey(), createTx: create.hash, complete: false }, null, 2) + "\n");
  const onChainAdmin = scValToNative(await read({ source: admin.publicKey(), contractId: vault, method: "admin" }));
  if (onChainAdmin !== admin.publicKey()) throw new Error(`admin() returned ${onChainAdmin}`);
  console.log(`  ✔ vault.admin() = ${onChainAdmin}`);

  // Step 4: small limits, because this is real money in an unaudited contract.
  const usdcContract = USDC.contractId(NETWORK);
  const xlmContract = Asset.native().contractId(NETWORK);
  const policies = [["USDC", usdcContract, 5n, 50n], ["XLM", xlmContract, 20n, 100n]];
  // On a resumed run where the post-quantum key is already set, steps 4 and 5 are done.
  const pqDone = scValToNative(await read({ source: admin.publicKey(), contractId: vault, method: "pq_approver" }));
  for (const [sym, contractId, threshold, daily] of pqDone ? [] : policies) {
    const r = await invoke({
      source: admin, signers: [approver], contractId: vault, method: "set_policy",
      args: [nativeToScVal(contractId, { type: "address" }), nativeToScVal(threshold * UNIT, { type: "i128" }), nativeToScVal(daily * UNIT, { type: "i128" }), xdr.ScVal.scvVoid()],
    });
    console.log(`  ✔ ${sym} policy: approval above ${threshold}, ${daily} a day\n    ${tx(r.hash)}`);
  }

  // Step 5: post-quantum approver. From here on, large outflows and policy changes need ML-DSA-65.
  if (!pqDone) {
    const pqr = await invoke({
      source: admin, signers: [approver], contractId: vault, method: "set_pq_approver",
      args: [xdr.ScVal.scvBytes(Buffer.from(pq.publicKey)), xdr.ScVal.scvVoid()],
    });
    console.log(`  ✔ post-quantum approver registered (ML-DSA-65)\n    ${tx(pqr.hash)}`);
  } else console.log("  ✔ policies and post-quantum approver already set");

  const out = {
    network: "mainnet", vault, admin: admin.publicKey(), approver: approver.publicKey(),
    wasmHash: wasmHash.toString("hex"), uploadTx: uploadHash, createTx: create.hash, deployedAt: new Date().toISOString(), complete: true,
    tokens: [
      { symbol: "USDC", name: "USD Coin", contract: usdcContract, decimals: 7 },
      { symbol: "XLM", name: "Stellar Lumens", contract: xlmContract, decimals: 7 },
    ],
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2) + "\n");
  fs.writeFileSync(SERVER_ENV, [
    "# Cubby server, MAINNET. Real money. Never commit this file.",
    "CUBBY_DEPLOYMENT=deployments/mainnet.json",
    `RPC_URL=${RPC_URL}`,
    `CUBBY_ADMIN_SECRET=${env.VAULT_ADMIN_SECRET}`,
    `CUBBY_APPROVER_SECRET=${env.VAULT_APPROVER_SECRET}`,
    `CUBBY_PQ_SEED=${env.PQ_SEED}`,
    "",
  ].join("\n"));
  console.log(`\nVault live on MAINNET: https://stellar.expert/explorer/public/contract/${vault}`);
  console.log("Saved deployments/mainnet.json (commit it) and apps/server/.env.mainnet (never commit it).");
  console.log("When you're done, `npm run recover:mainnet -- <your G address>` returns what's left to your wallet.");
}

main().catch((e) => { console.error("\nMainnet deploy failed:", e.message || e); process.exit(1); });
