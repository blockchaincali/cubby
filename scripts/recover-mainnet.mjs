// Return everything from the mainnet demo to your own wallet.
//
//   1. Sweeps whatever the vault still holds (USDC, XLM) to your address.
//      Your address must already hold USDC (have a USDC trustline) to receive USDC.
//   2. Closes the approver and admin accounts with account merges, which hands back
//      their whole XLM balance, minimum reserves included.
//
// Run:  cd scripts && npm run recover:mainnet -- G...YOUR_ADDRESS
//
// Only fees already paid are gone. The vault contract and every transaction stay on
// the ledger, so the README's mainnet proof remains valid after this.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, Operation, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { outflowMessage, pqKeypair, pqSign } from "cubby-sdk";
import { chain } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(here, ".env.mainnet");
const DEPLOY_FILE = path.join(here, "..", "deployments", "mainnet.json");
const RPC_URL = process.env.MAINNET_RPC_URL || "https://soroban-rpc.mainnet.stellar.gateway.fm";
const { classic, invoke, read } = chain({ rpcUrl: RPC_URL, passphrase: Networks.PUBLIC });
const tx = (h) => `https://stellar.expert/explorer/public/tx/${h}`;

const dest = process.argv[2];
if (!dest || !StrKey.isValidEd25519PublicKey(dest)) {
  console.error("Usage: npm run recover:mainnet -- G...YOUR_ADDRESS");
  process.exit(1);
}

const env = Object.fromEntries(fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const deploy = JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
const admin = Keypair.fromSecret(env.VAULT_ADMIN_SECRET);
const approver = Keypair.fromSecret(env.VAULT_APPROVER_SECRET);
if (dest === admin.publicKey() || dest === approver.publicKey()) throw new Error("Send it to your own wallet, not to the vault's keys");

async function main() {
  console.log(`Returning everything to ${dest}\n`);
  // 1. Empty the vault. Both keys sign, so the approval threshold never blocks it.
  for (const t of deploy.tokens) {
    const bal = BigInt(scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "balance", args: [nativeToScVal(t.contract, { type: "address" })] })));
    if (bal <= 0n) { console.log(`  · vault holds no ${t.symbol}`); continue; }
    try {
      // Sign with the post-quantum approver when the vault has one (large sweeps need it).
      let pqSig = xdr.ScVal.scvVoid();
      const pqKey = scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "pq_approver" }));
      if (pqKey && env.PQ_SEED) {
        const nonce = BigInt(scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "pq_nonce" })));
        const msg = outflowMessage({ vault: deploy.vault, nonce, action: "sweep", token: t.contract, to: dest, amount: bal, customerId: 0 });
        pqSig = xdr.ScVal.scvBytes(Buffer.from(pqSign(msg, pqKeypair(Buffer.from(env.PQ_SEED, "hex")).secretKey)));
      }
      const r = await invoke({
        source: admin, signers: [approver], contractId: deploy.vault, method: "sweep",
        args: [nativeToScVal(t.contract, { type: "address" }), nativeToScVal(dest, { type: "address" }), nativeToScVal(bal, { type: "i128" }), pqSig],
      });
      console.log(`  ✔ swept ${Number(bal) / 1e7} ${t.symbol} from the vault\n    ${tx(r.hash)}`);
    } catch (e) {
      console.log(`  ✖ couldn't sweep ${t.symbol}: ${e.message}`);
      if (t.symbol !== "XLM") console.log(`    Make sure ${dest} holds ${t.symbol} (has a trustline), or refund it from the dashboard first.`);
      throw new Error("Stopped before closing the accounts, so nothing is stranded. Fix the above and run again.");
    }
  }
  // 2. Close both accounts into your wallet.
  for (const [name, kp] of [["approver", approver], ["admin", admin]]) {
    try {
      const r = await classic(kp, [Operation.accountMerge({ destination: dest })]);
      console.log(`  ✔ ${name} account closed, its XLM sent to you\n    ${tx(r.hash)}`);
    } catch (e) {
      if (/404|not found/i.test(String(e.message))) { console.log(`  · ${name} account already closed`); continue; }
      throw e;
    }
  }
  console.log("\nDone. Check your wallet.");
}

main().catch((e) => { console.error("\nRecovery failed:", e.message || e); process.exit(1); });
