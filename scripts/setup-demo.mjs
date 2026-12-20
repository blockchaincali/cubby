// Prepare the testnet demo around the deployed vault:
//  1. Issue a test dollar (TUSD, 7 decimals) and deploy its Stellar Asset Contract.
//  2. Create a demo payer with a TUSD balance, so anyone can try Cubby without a wallet.
//  3. Set the vault's outflow policy for TUSD and XLM (needs admin AND approver signatures).
//  4. Register a post-quantum (ML-DSA-65) approver: from then on large outflows need its signature.
//  5. Write the token list to deployments/testnet.json and the server's .env. The post-quantum key is
//     NOT written to the server: on testnet it is published as a demo key for the approver page.
//
// Run after deploy:vault:  cd scripts && npm run setup:demo
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { Asset, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { pqKeypair, pqSign, policyMessage } from "cubby-sdk";
import { chain } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(here, ".env");
const DEPLOY_FILE = path.join(here, "..", "deployments", "testnet.json");
const SERVER_ENV = path.join(here, "..", "apps", "server", ".env");
const RPC_URL = process.env.RPC_URL || "https://soroban-testnet.stellar.org";
const NETWORK = Networks.TESTNET;
const { server, send, classic, invoke, read } = chain({ rpcUrl: RPC_URL, passphrase: NETWORK });
const link = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
const UNIT = 10_000_000n; // 7 decimals

function loadEnv() {
  const env = {};
  for (const line of (fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

async function fund(pub) {
  try { await server.getAccount(pub); return; } catch { /* not yet */ }
  const r = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!r.ok) throw new Error(`Friendbot failed for ${pub}`);
}

async function main() {
  const env = loadEnv();
  if (!env.VAULT_ADMIN_SECRET) throw new Error("Run `npm run deploy:vault` first (no admin key in scripts/.env)");
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
  const admin = Keypair.fromSecret(env.VAULT_ADMIN_SECRET);
  const approver = Keypair.fromSecret(env.VAULT_APPROVER_SECRET);
  env.TUSD_ISSUER_SECRET ||= Keypair.random().secret();
  env.DEMO_PAYER_SECRET ||= Keypair.random().secret();
  env.PQ_SEED ||= crypto.randomBytes(32).toString("hex");
  const pq = pqKeypair(Buffer.from(env.PQ_SEED, "hex"));
  fs.writeFileSync(ENV_FILE, `# Cubby testnet keys. Testnet only. Never commit this file.\n${Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
  const issuer = Keypair.fromSecret(env.TUSD_ISSUER_SECRET);
  const payer = Keypair.fromSecret(env.DEMO_PAYER_SECRET);
  await Promise.all([fund(issuer.publicKey()), fund(payer.publicKey())]);
  console.log(`  ✔ TUSD issuer ${issuer.publicKey()}\n  ✔ demo payer  ${payer.publicKey()}`);

  // 1. TUSD and its asset contract
  const tusd = new Asset("TUSD", issuer.publicKey());
  const tusdContract = tusd.contractId(NETWORK);
  try {
    const r = await invokeDeploySac(issuer, tusd);
    console.log(`  ✔ TUSD contract ${tusdContract}\n    ${link(r.hash)}`);
  } catch (e) {
    if (!/exist/i.test(String(e.message))) throw e;
    console.log(`  ✔ TUSD contract already deployed ${tusdContract}`);
  }

  // 2. Demo payer: trustline + 100,000 TUSD
  const pay = await classic(payer, [
    Operation.changeTrust({ asset: tusd }),
    Operation.payment({ destination: payer.publicKey(), asset: tusd, amount: "100000", source: issuer.publicKey() }),
  ], [issuer]);
  console.log(`  ✔ demo payer holds 100,000 TUSD\n    ${link(pay.hash)}`);

  // 3. Vault policy: admin alone up to 500 per outflow, approver above that, 10,000 a day.
  const xlmContract = Asset.native().contractId(NETWORK);
  const pqRegistered = scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "pq_approver" }));
  for (const [sym, contractId] of [["TUSD", tusdContract], ["XLM", xlmContract]]) {
    // Once the post-quantum approver exists, policy changes need its signature too.
    let pqSig = xdr.ScVal.scvVoid();
    if (pqRegistered) {
      const nonce = BigInt(scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "pq_nonce" })));
      pqSig = xdr.ScVal.scvBytes(Buffer.from(pqSign(policyMessage({ vault: deploy.vault, nonce, token: contractId, threshold: 500n * UNIT, dailyLimit: 10_000n * UNIT }), pq.secretKey)));
    }
    const r = await invoke({
      source: admin, signers: [approver], contractId: deploy.vault, method: "set_policy",
      args: [nativeToScVal(contractId, { type: "address" }), nativeToScVal(500n * UNIT, { type: "i128" }), nativeToScVal(10_000n * UNIT, { type: "i128" }), pqSig],
    });
    console.log(`  ✔ ${sym} policy set (approver above 500, 10,000/day)\n    ${link(r.hash)}`);
  }
  const policy = scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "policy", args: [nativeToScVal(tusdContract, { type: "address" })] }));
  console.log(`  ✔ vault.policy(TUSD) = ${JSON.stringify(policy, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);

  // 4. Post-quantum approver
  if (!pqRegistered) {
    const r = await invoke({
      source: admin, signers: [approver], contractId: deploy.vault, method: "set_pq_approver",
      args: [xdr.ScVal.scvBytes(Buffer.from(pq.publicKey)), xdr.ScVal.scvVoid()],
    });
    console.log(`  ✔ post-quantum approver registered (ML-DSA-65)\n    ${link(r.hash)}`);
  } else if (!Buffer.from(pqRegistered).equals(Buffer.from(pq.publicKey))) {
    throw new Error("This vault already has a different post-quantum approver than PQ_SEED in scripts/.env");
  } else console.log("  ✔ post-quantum approver already registered");

  // 5. Record tokens and write the server env
  deploy.tokens = [
    { symbol: "TUSD", name: "Test dollar", contract: tusdContract, decimals: 7, issuer: issuer.publicKey() },
    // Circle's testnet USDC: what cross-chain (CCTP) deposits mint on Stellar.
    { symbol: "USDC", name: "USD Coin (Circle testnet)", contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", decimals: 7, assetIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", faucetUrl: "https://faucet.circle.com" },
    { symbol: "XLM", name: "Stellar Lumens", contract: xlmContract, decimals: 7 },
  ];
  deploy.demoPayer = payer.publicKey();
  // Testnet only: publish the approver seed so anyone can try the approver device. Never do this on mainnet.
  deploy.demoApproverSeed = env.PQ_SEED;
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify(deploy, null, 2) + "\n");
  fs.mkdirSync(path.dirname(SERVER_ENV), { recursive: true });
  fs.writeFileSync(SERVER_ENV, [
    "# Cubby server (testnet). Never commit this file.",
    `RPC_URL=${RPC_URL}`,
    `CUBBY_ADMIN_SECRET=${env.VAULT_ADMIN_SECRET}`,
    `CUBBY_APPROVER_SECRET=${env.VAULT_APPROVER_SECRET}`,
    `CUBBY_DEMO_PAYER_SECRET=${env.DEMO_PAYER_SECRET}`,
    "PORT=3000",
    "",
  ].join("\n"));
  console.log("\nDemo ready. Tokens saved to deployments/testnet.json, server keys to apps/server/.env");
}

/** Deploy an asset's Stellar Asset Contract (a Soroban op, so it goes through prepareTransaction). */
async function invokeDeploySac(source, asset) {
  const acct = await server.getAccount(source.publicKey());
  let tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(Operation.createStellarAssetContract({ asset })).setTimeout(120).build();
  tx = await server.prepareTransaction(tx);
  tx.sign(source);
  return send(tx);
}

main().catch((e) => { console.error("\nSetup failed:", e.message || e); process.exit(1); });
