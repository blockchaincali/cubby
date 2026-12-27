// Give each token in deployments/<network>.json its payout policy (approval threshold and daily cap)
// if the vault doesn't have one yet. Until a token has a policy, every outflow of it needs the
// post-quantum approver, so this is about convenience, not safety.
//
// set_policy needs the admin, the approver and the post-quantum approver's ML-DSA-65 signature,
// so this runs on the approver's own machine, with the keys in scripts/.env.mainnet (or .env):
//
//   npm run policies -- --mainnet --dry-run   show what would change
//   npm run policies -- --mainnet             set the missing policies
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { pqKeypair, pqSign, policyMessage } from "cubby-sdk";
import { chain } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAINNET = process.argv.includes("--mainnet");
const DRY = process.argv.includes("--dry-run");
const ENV_FILE = path.join(here, MAINNET ? ".env.mainnet" : ".env");
const DEPLOY_FILE = path.join(here, "..", "deployments", MAINNET ? "mainnet.json" : "testnet.json");
const RPC_URL = process.env.RPC_URL || (MAINNET ? "https://soroban-rpc.mainnet.stellar.gateway.fm" : "https://soroban-testnet.stellar.org");
const NETWORK = MAINNET ? Networks.PUBLIC : Networks.TESTNET;
const link = (h) => `https://stellar.expert/explorer/${MAINNET ? "public" : "testnet"}/tx/${h}`;

function readEnv(file) {
  const env = {};
  for (const line of (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

async function main() {
  const env = readEnv(ENV_FILE);
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
  const adminSecret = env.VAULT_ADMIN_SECRET || env.ADMIN_SECRET;
  const approverSecret = env.VAULT_APPROVER_SECRET || env.APPROVER_SECRET;
  if (!adminSecret || !approverSecret) throw new Error(`Needs the admin and approver keys in ${ENV_FILE}.`);
  const admin = Keypair.fromSecret(adminSecret), approver = Keypair.fromSecret(approverSecret);
  const { invoke, read } = chain({ rpcUrl: RPC_URL, passphrase: NETWORK });
  const view = (method, args = []) => read({ source: admin.publicKey(), contractId: deploy.vault, method, args }).then(scValToNative);

  const pqOnChain = await view("pq_approver");
  const pq = env.PQ_SEED ? pqKeypair(Buffer.from(env.PQ_SEED, "hex")) : null;
  if (pqOnChain && (!pq || !Buffer.from(pqOnChain).equals(Buffer.from(pq.publicKey)))) {
    throw new Error(`PQ_SEED in ${path.basename(ENV_FILE)} isn't the vault's post-quantum approver key.`);
  }

  for (const t of deploy.tokens.filter((x) => x.policy)) {
    const current = await view("policy", [nativeToScVal(t.contract, { type: "address" })]);
    if (current) { console.log(`  · ${t.symbol}: already has a policy`); continue; }
    const unit = 10n ** BigInt(t.decimals ?? 7);
    const threshold = BigInt(t.policy.threshold) * unit, daily = BigInt(t.policy.daily) * unit;
    if (DRY) { console.log(`  → ${t.symbol}: would set approval above ${t.policy.threshold}, ${t.policy.daily} a day`); continue; }
    let sig = xdr.ScVal.scvVoid();
    if (pqOnChain) {
      const nonce = BigInt(await view("pq_nonce"));
      sig = xdr.ScVal.scvBytes(Buffer.from(pqSign(policyMessage({ vault: deploy.vault, nonce, token: t.contract, threshold, dailyLimit: daily }), pq.secretKey)));
    }
    const r = await invoke({
      source: admin, signers: [approver], contractId: deploy.vault, method: "set_policy",
      args: [nativeToScVal(t.contract, { type: "address" }), nativeToScVal(threshold, { type: "i128" }), nativeToScVal(daily, { type: "i128" }), sig],
    });
    console.log(`  ✔ ${t.symbol}: approval above ${t.policy.threshold}, ${t.policy.daily} a day\n    ${link(r.hash)}`);
  }
}

main().catch((e) => { console.error(`✖ ${e.message}`); process.exit(1); });
