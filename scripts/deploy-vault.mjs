// Deploy the Cubby vault to Stellar testnet. No Rust or Stellar CLI needed:
// GitHub Actions builds the WASM, this script downloads it, checks its hash, uploads it and
// creates the vault with an admin and an approver.
//
// Run:  cd scripts && npm install && npm run deploy:vault
// Keys: generated on first run and saved to scripts/.env (testnet only, never commit it).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  Keypair, Networks, TransactionBuilder, Operation, BASE_FEE, Address, Contract,
  nativeToScVal, scValToNative, rpc,
} from "@stellar/stellar-sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(here, ".env");
const OUT_FILE = path.join(here, "..", "deployments", "testnet.json");
const RPC_URL = process.env.RPC_URL || "https://soroban-testnet.stellar.org";
const RELEASE = "https://github.com/blockchaincali/cubby/releases/download/vault-latest";
const NETWORK = Networks.TESTNET;
const server = new rpc.Server(RPC_URL);
const tx = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
const contractLink = (c) => `https://stellar.expert/explorer/testnet/contract/${c}`;

function loadEnv() {
  const env = {};
  if (fs.existsSync(ENV_FILE)) {
    for (const line of fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2];
    }
  }
  return env;
}

function saveEnv(env) {
  const body = Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n");
  fs.writeFileSync(ENV_FILE, `# Cubby testnet keys. Testnet only. Never commit this file.\n${body}\n`);
}

async function fund(publicKey) {
  try { await server.getAccount(publicKey); return; } catch { /* not funded yet */ }
  const r = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
  if (!r.ok) throw new Error(`Friendbot failed for ${publicKey}: ${r.status}`);
}

async function submit(kp, op) {
  const account = await server.getAccount(kp.publicKey());
  let t = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(op).setTimeout(120).build();
  t = await server.prepareTransaction(t);
  t.sign(kp);
  const sent = await server.sendTransaction(t);
  if (sent.status === "ERROR") throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
  const res = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (res.status !== "SUCCESS") throw new Error(`tx ${sent.hash} ended ${res.status}`);
  return { hash: sent.hash, res };
}

async function getWasm() {
  const local = process.argv[2];
  if (local && !local.startsWith("--")) return fs.readFileSync(local);
  // --verified [tag]: deploy the attested build from the "Verified vault release" workflow, so the
  // vault shows verified source on StellarExpert (SEP-55).
  const vi = process.argv.indexOf("--verified");
  if (vi > -1) {
    const tag = process.argv[vi + 1] && !process.argv[vi + 1].startsWith("--") ? process.argv[vi + 1] : "vault-v1.0.0";
    const rel = await fetch(`https://api.github.com/repos/blockchaincali/cubby/releases/tags/${tag}`).then((r) => r.json());
    const asset = rel.assets?.find((a) => a.name.endsWith(".wasm"));
    if (!asset) throw new Error(`No WASM in release ${tag}. Has the "Verified vault release" workflow run?`);
    console.log(`Downloading the verified vault WASM ${asset.name} from ${tag}…`);
    const wasm = Buffer.from(await (await fetch(asset.browser_download_url)).arrayBuffer());
    const actual = crypto.createHash("sha256").update(wasm).digest("hex");
    const expected = (rel.body || "").match(/[0-9a-f]{64}/)?.[0];
    if (expected && expected !== actual) throw new Error(`WASM hash mismatch: release says ${expected}, got ${actual}`);
    console.log(`  ✔ WASM hash ${actual.slice(0, 16)}… matches the release (attested by GitHub)`);
    return wasm;
  }
  console.log("Downloading the vault WASM built by GitHub Actions…");
  const [wasmRes, shaRes] = await Promise.all([fetch(`${RELEASE}/cubby_vault.wasm`), fetch(`${RELEASE}/cubby_vault.wasm.sha256`)]);
  if (!wasmRes.ok) throw new Error(`Could not download the WASM (${wasmRes.status}). Has the "Vault contract" GitHub Action finished?`);
  const wasm = Buffer.from(await wasmRes.arrayBuffer());
  if (shaRes.ok) {
    const expected = (await shaRes.text()).trim().split(/\s+/)[0];
    const actual = crypto.createHash("sha256").update(wasm).digest("hex");
    if (expected !== actual) throw new Error(`WASM hash mismatch: expected ${expected}, got ${actual}`);
    console.log(`  ✔ WASM hash verified (${actual.slice(0, 16)}…)`);
  }
  return wasm;
}

async function main() {
  const env = loadEnv();
  if (!env.VAULT_ADMIN_SECRET) env.VAULT_ADMIN_SECRET = Keypair.random().secret();
  if (!env.VAULT_APPROVER_SECRET) env.VAULT_APPROVER_SECRET = Keypair.random().secret();
  saveEnv(env);
  const admin = Keypair.fromSecret(env.VAULT_ADMIN_SECRET);
  const approver = Keypair.fromSecret(env.VAULT_APPROVER_SECRET);

  const latest = await server.getLatestLedger();
  if (latest.protocolVersion < 30) throw new Error(`Testnet is on protocol ${latest.protocolVersion}; Cubby needs 30+`);
  await Promise.all([fund(admin.publicKey()), fund(approver.publicKey())]);
  console.log(`  ✔ admin    ${admin.publicKey()}\n  ✔ approver ${approver.publicKey()}`);

  const wasm = await getWasm();
  const upload = await submit(admin, Operation.uploadContractWasm({ wasm }));
  const wasmHash = crypto.createHash("sha256").update(wasm).digest();
  console.log(`  ✔ WASM uploaded\n    ${tx(upload.hash)}`);

  const create = await submit(admin, Operation.createCustomContract({
    address: new Address(admin.publicKey()),
    wasmHash,
    constructorArgs: [
      nativeToScVal(admin.publicKey(), { type: "address" }),
      nativeToScVal(approver.publicKey(), { type: "address" }),
    ],
  }));
  const vault = scValToNative(create.res.returnValue);
  console.log(`  ✔ vault created ${vault}\n    ${tx(create.hash)}`);

  // Read the admin back from the live contract to prove the constructor ran.
  const sim = await server.simulateTransaction(
    new TransactionBuilder(await server.getAccount(admin.publicKey()), { fee: BASE_FEE, networkPassphrase: NETWORK })
      .addOperation(new Contract(vault).call("admin")).setTimeout(30).build());
  const onChainAdmin = scValToNative(sim.result.retval);
  if (onChainAdmin !== admin.publicKey()) throw new Error(`admin() returned ${onChainAdmin}`);
  console.log(`  ✔ vault.admin() = ${onChainAdmin}`);

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  const out = {
    network: "testnet",
    vault,
    admin: admin.publicKey(),
    approver: approver.publicKey(),
    wasmHash: wasmHash.toString("hex"),
    uploadTx: upload.hash,
    createTx: create.hash,
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2) + "\n");
  console.log(`\nVault live on testnet: ${contractLink(vault)}\nSaved to deployments/testnet.json`);
}

main().catch((e) => { console.error("\nDeploy failed:", e.message || e); process.exit(1); });
