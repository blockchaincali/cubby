// Manage the vault's post-quantum (ML-DSA-65) approver key. The key lives with the approver, never
// on the server: these commands run on the approver's own machine.
//
//   npm run pq:demo-key            testnet only: publish the current approver seed in
//                                  deployments/testnet.json so anyone can try the approver page
//   npm run pq:rotate              register a brand-new approver key, signed by the current one
//   npm run pq:rotate -- --mainnet the same on mainnet (uses scripts/.env.mainnet)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, scValToNative, xdr } from "@stellar/stellar-sdk";
import { pqKeypair, pqSign, rotateMessage } from "cubby-sdk";
import { chain } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAINNET = process.argv.includes("--mainnet");
const ENV_FILE = path.join(here, MAINNET ? ".env.mainnet" : ".env");
const DEPLOY_FILE = path.join(here, "..", "deployments", MAINNET ? "mainnet.json" : "testnet.json");
const SERVER_ENV = path.join(here, "..", "apps", "server", MAINNET ? ".env.mainnet" : ".env");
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
function writeEnv(file, env, header) {
  fs.writeFileSync(file, `${header}\n${Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
}
/** The server no longer needs (or reads) the seed: take it out of the server's .env. */
function stripServerSeed() {
  if (!fs.existsSync(SERVER_ENV)) return;
  const before = fs.readFileSync(SERVER_ENV, "utf8");
  const after = before.split(/\r?\n/).filter((l) => !/^\s*CUBBY_PQ_SEED\s*=/.test(l)).join("\n");
  if (after !== before) { fs.writeFileSync(SERVER_ENV, after); console.log(`  ✔ removed CUBBY_PQ_SEED from ${path.relative(process.cwd(), SERVER_ENV)}`); }
}

async function main() {
  const cmd = process.argv[2];
  const env = readEnv(ENV_FILE);
  if (!env.PQ_SEED) throw new Error(`No PQ_SEED in ${ENV_FILE}. This machine isn't the approver.`);
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));

  if (cmd === "publish-demo") {
    if (MAINNET) throw new Error("Never publish a mainnet approver key.");
    deploy.demoApproverSeed = env.PQ_SEED;
    fs.writeFileSync(DEPLOY_FILE, JSON.stringify(deploy, null, 2) + "\n");
    console.log("  ✔ testnet demo approver key published in deployments/testnet.json");
    stripServerSeed();
    console.log("\nCommit deployments/testnet.json, and delete CUBBY_PQ_SEED from the testnet service's variables on Railway.");
    return;
  }

  if (cmd === "rotate") {
    const { invoke, read } = chain({ rpcUrl: RPC_URL, passphrase: NETWORK });
    const adminSecret = env.VAULT_ADMIN_SECRET || env.ADMIN_SECRET;
    const approverSecret = env.VAULT_APPROVER_SECRET || env.APPROVER_SECRET;
    if (!adminSecret || !approverSecret) throw new Error(`Rotation needs the admin and approver keys in ${ENV_FILE}.`);
    const admin = Keypair.fromSecret(adminSecret), approver = Keypair.fromSecret(approverSecret);
    const current = pqKeypair(Buffer.from(env.PQ_SEED, "hex"));
    const onChain = scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "pq_approver" }));
    if (!onChain || !Buffer.from(onChain).equals(Buffer.from(current.publicKey))) throw new Error("PQ_SEED on this machine isn't the vault's current approver key.");
    const newSeed = crypto.randomBytes(32).toString("hex");
    const next = pqKeypair(Buffer.from(newSeed, "hex"));
    const nonce = BigInt(scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "pq_nonce" })));
    const sig = pqSign(rotateMessage({ vault: deploy.vault, nonce, newPublicKey: next.publicKey }), current.secretKey);
    const r = await invoke({
      source: admin, signers: [approver], contractId: deploy.vault, method: "set_pq_approver",
      args: [xdr.ScVal.scvBytes(Buffer.from(next.publicKey)), xdr.ScVal.scvBytes(Buffer.from(sig))],
    });
    env.PREVIOUS_PQ_SEED = env.PQ_SEED;
    env.PQ_SEED = newSeed;
    writeEnv(ENV_FILE, env, `# Cubby ${MAINNET ? "mainnet" : "testnet"} keys. Never commit this file.`);
    const fp = crypto.createHash("sha256").update(Buffer.from(next.publicKey)).digest("hex").slice(0, 16);
    console.log(`  ✔ post-quantum approver rotated to ${fp}… (signed by the old key)\n    ${link(r.hash)}`);
    console.log(`  ✔ new seed saved to ${path.basename(ENV_FILE)} as PQ_SEED. Import it on the approver device.`);
    if (!MAINNET && deploy.demoApproverSeed) {
      deploy.demoApproverSeed = newSeed;
      fs.writeFileSync(DEPLOY_FILE, JSON.stringify(deploy, null, 2) + "\n");
      console.log("  ✔ testnet demo approver key updated in deployments/testnet.json");
    }
    stripServerSeed();
    return;
  }
  console.log("Usage: node pq-key.mjs publish-demo | rotate [--mainnet]");
}

main().catch((e) => { console.error(`\n✖ ${e.message}`); process.exit(1); });
