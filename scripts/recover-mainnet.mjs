// Return everything from the mainnet demo to your own wallet.
//
//   1. Sweeps whatever the vault still holds (USDC, XLM) to your address.
//      Your address must already hold USDC (have a USDC trustline) to receive USDC.
//   2. Closes the approver and admin accounts with account merges, which hands back
//      their whole XLM balance, minimum reserves included.
//
// Run:  cd scripts && npm run recover:mainnet -- G...YOUR_ADDRESS [--usdc-to G...] [--skip-usdc]
//       add --xlm-only to take back only the spare XLM and keep the demo live
//
// Only fees already paid are gone. The vault contract and every transaction stay on
// the ledger, so the README's mainnet proof remains valid after this.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Asset, Keypair, Networks, Operation, StrKey, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { outflowMessage, pqKeypair, pqSign } from "cubby-sdk";
import { chain } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(here, ".env.mainnet");
const DEPLOY_FILE = path.join(here, "..", "deployments", "mainnet.json");
const RPC_URL = process.env.MAINNET_RPC_URL || "https://soroban-rpc.mainnet.stellar.gateway.fm";
const { classic, invoke, read } = chain({ rpcUrl: RPC_URL, passphrase: Networks.PUBLIC });
const tx = (h) => `https://stellar.expert/explorer/public/tx/${h}`;

const dest = process.argv[2];
// Optional: --usdc-to G... sends non-XLM tokens to another of your wallets (one that holds a USDC
// trustline, e.g. the wallet you paid from); --skip-usdc leaves them in the vault for good.
const flag = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const tokenDest = flag("--usdc-to");
const skipTokens = process.argv.includes("--skip-usdc");
// --xlm-only: take back the admin account's spare XLM but keep the live demo running: the vault,
// its USDC, both accounts and the mainnet site stay as they are. Run the full recovery later.
const xlmOnly = process.argv.includes("--xlm-only");
const KEEP_XLM = 2; // covers the 1 XLM minimum balance plus fees for the final recovery
if (tokenDest && !StrKey.isValidEd25519PublicKey(tokenDest)) { console.error("--usdc-to needs a G... address"); process.exit(1); }
if (!dest || !StrKey.isValidEd25519PublicKey(dest)) {
  console.error("Usage: npm run recover:mainnet -- G...YOUR_ADDRESS");
  process.exit(1);
}

const env = Object.fromEntries(fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const deploy = JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
const admin = Keypair.fromSecret(env.VAULT_ADMIN_SECRET);
const approver = Keypair.fromSecret(env.VAULT_APPROVER_SECRET);
if (dest === admin.publicKey() || dest === approver.publicKey()) throw new Error("Send it to your own wallet, not to the vault's keys");

async function xlmOnlyRecovery() {
  const r0 = await fetch(`https://horizon.stellar.org/accounts/${admin.publicKey()}`);
  if (!r0.ok) throw new Error(`Couldn't read the admin account (${r0.status})`);
  const native = (await r0.json()).balances.find((b) => b.asset_type === "native");
  const spare = Math.floor((Number(native.balance) - KEEP_XLM) * 1e7) / 1e7;
  if (spare <= 0) { console.log(`  · admin holds ${native.balance} XLM, nothing spare to send`); return; }
  const r = await classic(admin, [Operation.payment({ destination: dest, asset: Asset.native(), amount: spare.toFixed(7) })]);
  console.log(`  ✔ sent ${spare} XLM from the admin account to you (kept ${KEEP_XLM} XLM so the live demo keeps working)\n    ${tx(r.hash)}`);
  console.log("\nThe vault, its USDC and the mainnet site are untouched. After judging, run the full recovery without --xlm-only.");
}

async function main() {
  if (xlmOnly) { console.log(`Sending the spare XLM to ${dest}\n`); return xlmOnlyRecovery(); }
  console.log(`Returning everything to ${dest}\n`);
  // 1. Empty the vault. Both keys sign, so the approval threshold never blocks it.
  for (const t of deploy.tokens) {
    const bal = BigInt(scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "balance", args: [nativeToScVal(t.contract, { type: "address" })] })));
    if (bal <= 0n) { console.log(`  · vault holds no ${t.symbol}`); continue; }
    const isXlm = t.symbol === "XLM";
    if (!isXlm && skipTokens) { console.log(`  · left ${Number(bal) / 1e7} ${t.symbol} in the vault (--skip-usdc)`); continue; }
    const to = !isXlm && tokenDest ? tokenDest : dest;
    try {
      // Sign with the post-quantum approver when the vault has one (large sweeps need it).
      let pqSig = xdr.ScVal.scvVoid();
      const pqKey = scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "pq_approver" }));
      if (pqKey && env.PQ_SEED) {
        const nonce = BigInt(scValToNative(await read({ source: admin.publicKey(), contractId: deploy.vault, method: "pq_nonce" })));
        const msg = outflowMessage({ vault: deploy.vault, nonce, action: "sweep", token: t.contract, to, amount: bal, customerId: 0 });
        pqSig = xdr.ScVal.scvBytes(Buffer.from(pqSign(msg, pqKeypair(Buffer.from(env.PQ_SEED, "hex")).secretKey)));
      }
      const r = await invoke({
        source: admin, signers: [approver], contractId: deploy.vault, method: "sweep",
        args: [nativeToScVal(t.contract, { type: "address" }), nativeToScVal(to, { type: "address" }), nativeToScVal(bal, { type: "i128" }), pqSig],
      });
      console.log(`  ✔ swept ${Number(bal) / 1e7} ${t.symbol} from the vault to ${to}\n    ${tx(r.hash)}`);
    } catch (e) {
      console.log(`  ✖ couldn't sweep ${t.symbol}: ${e.message}`);
      if (!isXlm) console.log(`    ${to} can't receive ${t.symbol} (no trustline). Add a ${t.symbol} trustline there, or rerun with\n    --usdc-to G...ANOTHER_WALLET_WITH_${t.symbol}  (e.g. the wallet you paid from), or --skip-usdc to leave it.`);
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
