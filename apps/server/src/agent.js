// A stand-alone "AI agent" that pays per API call with x402, into its own Cubby W-address.
// It makes a fresh testnet wallet, funds it (Friendbot + the Cubby faucet), then calls the paid
// endpoint: gets HTTP 402, pays, and receives the data.
//
//   npm run agent -- https://cubby-testnet.up.railway.app rk_myagent
//
// Or pay from an identity made with the Stellar CLI (the flow in Stellar's agent-CLI x402 guide):
//   stellar keys generate agent-1 --network testnet --fund
//   STELLAR_SECRET="$(stellar keys secret agent-1)" npm run agent -- https://cubby-testnet.up.railway.app rk_myagent
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { runAgent } from "./x402.js";

const base = (process.argv[2] || "https://cubby-testnet.up.railway.app").replace(/\/$/, "");
const apiKey = process.argv[3] || `rk_${Math.random().toString(36).slice(2, 10)}`;
const post = async (path, body) => {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${j.error || r.status}`);
  return j;
};

const cfg = await fetch(`${base}/api/config`).then((r) => r.json());
if (cfg.network !== "testnet") throw new Error("The agent demo runs on testnet. Point it at the testnet copy.");
if (!cfg.x402) throw new Error("x402 isn't enabled on that server.");
const fromCli = Boolean(process.env.STELLAR_SECRET);
const agent = fromCli ? Keypair.fromSecret(process.env.STELLAR_SECRET.trim()) : Keypair.random();
console.log(`Agent wallet ${agent.publicKey()}${fromCli ? " (Stellar CLI identity)" : ""} · API key ${apiKey}`);
if (!fromCli) { await post("/api/faucet/xlm", { address: agent.publicKey() }); console.log("  ✔ funded with test XLM (Friendbot)"); }
const f = await post("/api/faucet/build", { from: agent.publicKey(), token: cfg.tokens[0].symbol });
const tx = TransactionBuilder.fromXDR(f.xdr, Networks.TESTNET);
tx.sign(agent);
await post("/api/pay/submit", { xdr: tx.toXDR() });
console.log(`  ✔ holds ${f.amount} ${f.token}`);

const r = await runAgent({ url: `${base}/api/agent/quote`, apiKey, agentSecret: agent.secret(), network: "testnet", rpcUrl: process.env.RPC_URL || "https://soroban-testnet.stellar.org" });
const pay = r.steps[0].accepts?.[0];
console.log(`  ✔ HTTP 402: pay ${pay?.amount} units to ${pay?.payTo}`);
console.log(`  ✔ paid and got the data: ${JSON.stringify(r.body.data)}`);
if (r.settlement?.transaction) console.log(`    https://stellar.expert/explorer/testnet/tx/${r.settlement.transaction}`);
