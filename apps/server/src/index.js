// Cubby server: REST API, live watcher on the vault, signed webhooks, dashboard and pay page.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import QRCode from "qrcode";
import {
  Account, Asset, BASE_FEE, Contract, Keypair, MuxedAccount, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { Books, Watcher, cubbyAddress, outflowMessage, policyMessage, pqKeypair, pqSign, pqVerify } from "cubby-sdk";
import { chain, isTransient } from "./chain.js";
import { openStore } from "./store.js";
import { checkWebhookUrl, deliver } from "./webhooks.js";
import { mountX402, runAgent, lastError as x402Error } from "./x402.js";
import { createCctp } from "./cctp.js";
import { createLab } from "./lab.js";
import { createOperator } from "./operator.js";
import { createAssist } from "./assist.js";
import { createBilling, PLANS } from "./billing.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// A failed background task (an RPC hiccup, a dropped stream) shouldn't take the whole server down.
process.on("unhandledRejection", (e) => console.error("[cubby] unhandled:", e?.stack || e));
process.on("uncaughtException", (e) => console.error("[cubby] uncaught:", e?.stack || e));
if (process.argv.includes("--mainnet")) process.env.CUBBY_ENV ||= "mainnet";
if (process.env.CUBBY_ENV === "mainnet") process.env.CUBBY_DEPLOYMENT ||= "deployments/mainnet.json";
// CUBBY_ENV=mainnet loads apps/server/.env.mainnet instead of .env.
loadDotEnv(path.join(here, "..", process.env.CUBBY_ENV ? `.env.${process.env.CUBBY_ENV}` : ".env"));

const ROOT = path.join(here, "..", "..", "..");
const DEPLOYMENT = JSON.parse(fs.readFileSync(path.resolve(ROOT, process.env.CUBBY_DEPLOYMENT || "deployments/testnet.json"), "utf8"));
const NETWORK = DEPLOYMENT.network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
const RPC_URL = process.env.RPC_URL || "https://soroban-testnet.stellar.org";
const EXPLORER = DEPLOYMENT.network === "mainnet" ? "https://stellar.expert/explorer/public" : "https://stellar.expert/explorer/testnet";
const VAULT = DEPLOYMENT.vault;
const TOKENS = DEPLOYMENT.tokens || [{ symbol: "XLM", name: "Stellar Lumens", contract: Asset.native().contractId(NETWORK), decimals: 7 }];
// Without the admin key the server runs read-only: it watches the vault and reconciles payments,
// but refunds, payouts and sweeps are switched off. That is enough for anyone to clone and run it.
const admin = process.env.CUBBY_ADMIN_SECRET ? Keypair.fromSecret(process.env.CUBBY_ADMIN_SECRET) : null;
const ADMIN_ADDRESS = admin?.publicKey() ?? DEPLOYMENT.admin;
const approver = process.env.CUBBY_APPROVER_SECRET ? Keypair.fromSecret(process.env.CUBBY_APPROVER_SECRET) : null;
const demoPayer = process.env.CUBBY_DEMO_PAYER_SECRET ? Keypair.fromSecret(process.env.CUBBY_DEMO_PAYER_SECRET) : null;
const port = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");

const net = chain({ rpcUrl: RPC_URL, passphrase: NETWORK });
const DEFAULT_DATA = path.join(here, "..", DEPLOYMENT.network === "mainnet" ? "data-mainnet" : "data");
const DATA_DIR = process.env.DATA_DIR || DEFAULT_DATA;
// Moving to a new DATA_DIR (e.g. a mounted volume): bring the existing books along the first time.
if (DATA_DIR !== DEFAULT_DATA && !fs.existsSync(path.join(DATA_DIR, "cubby.db")) && fs.existsSync(DEFAULT_DATA)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const f of fs.readdirSync(DEFAULT_DATA)) if (/^(cubby\.db(-wal|-shm)?|state\.json)$/.test(f)) fs.copyFileSync(path.join(DEFAULT_DATA, f), path.join(DATA_DIR, f));
  console.log(`[cubby] copied existing data from ${DEFAULT_DATA} to ${DATA_DIR}`);
}
const store = await openStore(DATA_DIR, DEPLOYMENT.vault);
const books = store.books;
const billing = createBilling({ store, tokens: TOKENS });
// Cubby's own fee account. Each merchant pays it at a muxed address (the account plus a merchant id
// derived from the vault), so Cubby's fees arrive already labelled with who paid: a cubby for Cubby.
// On testnet the account is derived from the admin key and set up at startup; on mainnet it's configured.
const feeKeys = DEPLOYMENT.network !== "mainnet" && admin
  ? Keypair.fromRawEd25519Seed(crypto.createHash("sha256").update(`cubby-platform-fees:${admin.secret()}`).digest()) : null;
const FEE_ACCOUNT = process.env.CUBBY_FEE_ACCOUNT || DEPLOYMENT.feeAccount || feeKeys?.publicKey() || null;
const MERCHANT_ID = BigInt("0x" + crypto.createHash("sha256").update(VAULT).digest("hex").slice(0, 15)).toString();
const FEE_ADDRESS = FEE_ACCOUNT ? new MuxedAccount(new Account(FEE_ACCOUNT, "0"), MERCHANT_ID).accountId() : null;
// First run of billing: count this month's payments that landed before billing existed.
if (!store.billing) {
  const m = new Date().toISOString().slice(0, 7);
  billing.state();
  for (const e of [...store.activity].reverse()) {
    if (e.type === "payment.received" && e.customerId != null && e.amount != null && String(e.at).startsWith(m)) billing.onPayment({ token: e.token, amount: e.amount, txHash: e.txHash, customerId: e.customerId, customerLabel: e.customerLabel });
  }
}
const sseClients = new Set();
let latestLedger = null;

// ------------------------------------------------------------------ helpers
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
const send = (res, v, status = 200) => res.status(status).type("json").send(json(v));
const tokenBy = (q) => TOKENS.find((t) => t.symbol === q || t.contract === q);
function toUnits(amount, decimals) {
  const s = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw httpError(400, `Bad amount: ${amount}`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw httpError(400, `Too many decimals (max ${decimals})`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}
const fmtUnits = (v, d) => { const n = BigInt(v), neg = n < 0n, a = neg ? -n : n, w = a / 10n ** BigInt(d), f = (a % 10n ** BigInt(d)).toString().padStart(d, "0").replace(/0+$/, ""); return `${neg ? "-" : ""}${w}${f ? `.${f}` : ""}`; };
function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, extra });
}
const txUrl = (h) => `${EXPLORER}/tx/${h}`;
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => send(res, { error: e.message, ...(e.extra || {}) }, e.status || 500));

function customerView(c) {
  const balances = TOKENS.map((t) => ({ token: t.symbol, ...books.balance(c.id, t.contract) }));
  const invoices = books.invoicesFor(c.id);
  return {
    ...c,
    cubby: cubbyAddress(VAULT, c.id),
    balances,
    openInvoices: invoices.filter((i) => i.status === "open" || i.status === "partial").length,
  };
}
function invoiceView(inv) {
  const t = tokenBy(inv.token);
  const customer = books.customers.get(inv.customerId);
  return {
    ...inv,
    tokenSymbol: t?.symbol,
    decimals: t?.decimals ?? 7,
    remaining: inv.amount - inv.paid,
    customer: customer ? { id: customer.id, label: customer.label } : { id: inv.customerId, label: `Customer ${inv.customerId}` },
    cubby: cubbyAddress(VAULT, inv.customerId),
    payUrl: `${PUBLIC_URL}/pay/${inv.id}`,
  };
}

// ------------------------------------------------------------------ activity, webhooks, live stream
// Older activity: mark payments that paid for an x402 call (the flag was added later).
{ const x = new Set(store.activity.filter((e) => e.type === "x402.paid").map((e) => e.txHash)); for (const e of store.activity) if (e.type !== "x402.paid" && x.has(e.txHash)) e.x402 = true; }
function record(effects, events = []) {
  const byTx = new Map(events.map((e) => [e.txHash, e]));
  for (const fx of effects) {
    const entry = { id: crypto.randomUUID(), at: new Date().toISOString(), ...fx };
    if (fx.customerId && books.customers.has(String(fx.customerId))) entry.customerLabel = books.customers.get(String(fx.customerId)).label;
    if (fx.txHash) entry.explorer = txUrl(fx.txHash);
    // A cross-chain deposit arrives from Circle's forwarder contract: never refund to that.
    if (fx.type === "payment.received" && fx.from !== cctp?.config.forwarder) store.lastPayer[`${fx.customerId}|${fx.token}`] = fx.from;
    const via = (fx.txHash || entry.txHash) && cctp?.viaFor(fx.txHash || entry.txHash);
    if (via) entry.via = via;
    if (!entry.txHash && byTx.size === 1) entry.txHash = [...byTx.keys()][0];
    if (entry.txHash && store.pqTxs?.includes(entry.txHash)) entry.pq = true;
    if (fx.type !== "x402.paid" && entry.txHash && store.activity.some((x) => x.type === "x402.paid" && x.txHash === entry.txHash)) entry.x402 = true;
    if (fx.type === "sweep.sent" && FEE_ACCOUNT && [FEE_ACCOUNT, FEE_ADDRESS].includes(String(fx.to))) entry.cubbyFeeSweep = true;
    if (fx.type === "payment.received" && fx.customerId != null && fx.amount != null) {
      const fee = billing.onPayment({ token: fx.token, amount: fx.amount, txHash: entry.txHash, customerId: fx.customerId, customerLabel: entry.customerLabel });
      if (fee > 0n) entry.cubbyFee = fmtUnits(fee, tokenBy(fx.token)?.decimals ?? 7);
    }
    store.activity.unshift(entry);
    for (const c of sseClients) c.write(`data: ${json(entry)}\n\n`);
    if (store.webhooks.length) void deliver(store.webhooks, entry, json);
  }
  store.activity.splice(300);
  store.save();
}

// ------------------------------------------------------------------ cross-chain deposits (CCTP)
const cctp = createCctp({
  network: DEPLOYMENT.network, vault: VAULT, rpcUrl: RPC_URL, books, store, admin, txUrl,
  invoke: (o) => net.invoke(o),
  onUpdate: (j) => { for (const c of sseClients) c.write(`event: cctp\ndata: ${json(j)}\n\n`); if (j.status === "minted") setTimeout(() => watcher.poll().catch(() => {}), 2000); },
});

// ------------------------------------------------------------------ watcher
const watcher = new Watcher({
  attribute: (e) => cctp.attribute(e),
  rpcUrl: RPC_URL,
  vault: VAULT,
  tokens: TOKENS.map((t) => t.contract),
  books,
  cursor: store.cursor || undefined,
  startLedger: process.env.START_LEDGER ? Number(process.env.START_LEDGER) : undefined,
  onCursor: (c) => { store.cursor = c; },
  onEffects: (effects, events) => record(effects, events),
  intervalMs: 4000,
});

// ------------------------------------------------------------------ chain actions
/** What the treasury (where sweeps go by default: the admin address) holds of a token. */
async function treasuryBalance(token) {
  try {
    return String(scValToNative(await net.read({ source: ADMIN_ADDRESS, contractId: token, method: "balance", args: [nativeToScVal(ADMIN_ADDRESS, { type: "address" })] })));
  } catch {
    return null; // e.g. no trustline yet
  }
}
async function vaultBalance(token) {
  try {
    return scValToNative(await net.read({ source: ADMIN_ADDRESS, contractId: VAULT, method: "balance", args: [nativeToScVal(token, { type: "address" })] }));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ post-quantum approver
// The vault's ML-DSA-65 approver key never lives on this server. When an outflow is above the
// threshold, the server opens an approval request; the approver device (any browser holding the
// key, see /approver) rebuilds the exact message from the request's details, signs it, and sends
// back only the signature. The server checks it against the key registered on-chain, then submits.
if (process.env.CUBBY_PQ_SEED) console.warn("[cubby] CUBBY_PQ_SEED is ignored: the post-quantum approver key belongs on the approver's device, not the server.");
let pqOnChain = null; // { registered, fingerprint, publicKey (hex) }
async function pqStatus(force = false) {
  if (pqOnChain && !force) return pqOnChain;
  try {
    const key = scValToNative(await net.read({ source: ADMIN_ADDRESS, contractId: VAULT, method: "pq_approver" }));
    pqOnChain = key
      ? { registered: true, fingerprint: crypto.createHash("sha256").update(Buffer.from(key)).digest("hex").slice(0, 16), publicKey: Buffer.from(key).toString("hex") }
      : { registered: false, fingerprint: null, publicKey: null };
  } catch {
    pqOnChain = { registered: false, fingerprint: null, publicKey: null, unknown: true };
  }
  return pqOnChain;
}
const pqPublic = () => pqOnChain && { registered: pqOnChain.registered, fingerprint: pqOnChain.fingerprint, unknown: pqOnChain.unknown };

/** Approval requests waiting for the approver device. Short-lived, so kept in memory. */
const approvals = new Map();
function approvalView(a) {
  const t = tokenBy(a.token);
  const c = a.customerId !== undefined ? books.customers.get(String(a.customerId)) : null;
  return {
    id: a.id, status: a.status, createdAt: a.createdAt, error: a.error, result: a.result,
    action: a.method, vault: VAULT, token: a.token, tokenSymbol: t?.symbol, decimals: t?.decimals ?? 7,
    to: a.to, amount: a.amount, customerId: a.customerId ?? 0, customerLabel: c?.label, nonce: a.nonce,
    network: DEPLOYMENT.network, fingerprint: pqOnChain?.fingerprint,
  };
}
async function openApproval({ method, token, customerId, to, amount }) {
  const nonce = BigInt(scValToNative(await net.read({ source: ADMIN_ADDRESS, contractId: VAULT, method: "pq_nonce" })));
  for (const [id, a] of approvals) if (Date.now() - Date.parse(a.createdAt) > 15 * 60_000) approvals.delete(id);
  const a = { id: crypto.randomBytes(6).toString("hex"), method, token, customerId, to, amount, nonce, status: "pending", createdAt: new Date().toISOString() };
  approvals.set(a.id, a);
  for (const c of sseClients) c.write(`event: approval\ndata: ${json(approvalView(a))}\n\n`);
  return a;
}

async function submitOutflow({ method, token, customerId, to, amount }, sigScVal, signers = []) {
  const args = [nativeToScVal(token, { type: "address" })];
  if (customerId !== undefined) args.push(nativeToScVal(BigInt(customerId), { type: "u64" }));
  args.push(nativeToScVal(to, { type: "address" }), nativeToScVal(amount, { type: "i128" }), sigScVal ?? xdr.ScVal.scvVoid());
  const r = await net.invoke({ source: admin, contractId: VAULT, method, args, signers });
  setTimeout(() => watcher.poll().catch(() => {}), 1500);
  return r;
}
function outflowError(e) {
  const msg = String(e.message);
  if (/Error\(Contract, #2\)/.test(msg)) return httpError(409, "That's over the vault's daily outflow limit. It resets at midnight UTC.");
  if (/Error\(Contract, #10\)|balance is not sufficient|insufficient/i.test(msg)) return httpError(409, "The vault doesn't hold enough of that token.");
  if (/Error\(Contract, #13\)/.test(msg)) return httpError(409, "The destination can't hold that token yet (no trustline). Add the token to that wallet, or send to an address that already holds it.");
  if (/Error\(Crypto/.test(msg)) return httpError(409, "The vault rejected the post-quantum signature (the nonce may have moved on). Open a new approval and sign again.");
  return httpError(502, msg);
}

/** Refund, payout or sweep through the vault. Above the policy threshold it needs approval:
 *  an ML-DSA-65 signature from the approver device when the vault has a post-quantum approver,
 *  else the classical approver key. */
async function outflow({ method, token, customerId, to, amount, approve }) {
  if (!admin) throw httpError(503, "This copy runs read-only. Set CUBBY_ADMIN_SECRET to send refunds, payouts or sweeps.");
  const pq = await pqStatus();
  try {
    const r = await submitOutflow({ method, token, customerId, to, amount }, null, approve && approver && !pq.registered ? [approver] : []);
    return { hash: r.hash, explorer: txUrl(r.hash), pq: false };
  } catch (e) {
    const msg = String(e.message);
    if (/Error\(Contract, #4\)/.test(msg)) {
      const a = await openApproval({ method, token, customerId, to, amount });
      throw httpError(409, "Above the approval threshold. The post-quantum approver must sign this on their device.", { needsApproval: true, pq: true, approval: approvalView(a) });
    }
    if (approver && msg.includes(approver.publicKey())) throw httpError(409, "This amount is above the approval threshold. The approver must sign.", { needsApproval: true, pq: false });
    throw outflowError(e);
  }
}

// ------------------------------------------------------------------ API
const app = express();
app.use(express.json());

// ------------------------------------------------------------------ x402: pay-per-call into a W-address
// Each API key is a customer with its own cubby. A call to /api/agent/quote answers HTTP 402 with
// that key's W-address as payTo; the caller pays, the facilitator settles, and the payment lands
// in the vault already labelled with the key. Runs wherever this server can pay the settlement fee.
const X402_PRICE = toUnits(process.env.CUBBY_X402_PRICE || (DEPLOYMENT.network === "mainnet" ? "0.01" : "0.05"), TOKENS[0].decimals);
// Businesses price their own API: each key can carry its own rate, set from the dashboard.
const X402_MAX = 10n ** BigInt(TOKENS[0].decimals); // 1 token per call: the demo agent's budget
const priceFor = (apiKey) => { const p = store.keyPrices[apiKey]; return p != null ? BigInt(p) : X402_PRICE; };
const x402 = admin
  ? mountX402(app, {
    network: DEPLOYMENT.network, rpcUrl: RPC_URL, vault: VAULT, token: TOKENS[0], price: X402_PRICE, priceFor,
    facilitatorSecret: admin.secret(), books, store,
    onPaid: (p) => { record([{ type: "x402.paid", customerId: p.customerId, token: TOKENS[0].contract, amount: p.amount, txHash: p.txHash, from: p.payer, apiKey: p.apiKey }]); setTimeout(() => watcher.poll().catch(() => {}), 1500); },
    resource: async () => ({ ledger: latestLedger, vault: VAULT, customers: books.customers.size, at: new Date().toISOString(), note: "A paid response. Replace this handler with your own API." }),
  })
  : null;

/** Run an "AI agent" that pays per call with the demo wallet, so anyone can watch x402 work. */
app.post("/api/agent/demo", wrap(async (req, res) => {
  if (!x402) throw httpError(503, "x402 needs the server's admin key to settle payments. Try it on the testnet copy.");
  if (!demoPayer) throw httpError(503, "No demo wallet configured for the agent.");
  const apiKey = /^rk_[A-Za-z0-9]{3,32}$/.test(String(req.body?.apiKey || "")) ? req.body.apiKey : "rk_agent";
  x402Error.value = null;
  try {
    const r = await runAgent({ url: `http://127.0.0.1:${port}/api/agent/quote`, apiKey, agentSecret: demoPayer.secret(), network: DEPLOYMENT.network, rpcUrl: RPC_URL });
    const tx = r.settlement?.transaction;
    send(res, { ...r, explorer: tx ? txUrl(tx) : null, price: priceFor(apiKey), token: TOKENS[0].symbol });
  } catch (e) {
    throw httpError(502, `The agent's paid call failed: ${e.message}`, { steps: e.steps, detail: x402Error.value });
  }
}));
app.get("/api/agent/payments", (req, res) => {
  const k = String(req.query.key || "rk_agent");
  const id = store.apiKeys[k];
  send(res, { apiKey: k, customerId: id ?? null, cubby: id ? cubbyAddress(VAULT, id) : null, price: priceFor(k), defaultPrice: X402_PRICE, custom: store.keyPrices[k] != null, token: TOKENS[0].symbol, enabled: Boolean(x402), payments: store.x402Payments(k).map((p) => ({ ...p, explorer: txUrl(p.txHash) })) });
});
/** Set (or clear) one API key's price per call. The next 402 for that key quotes it. */
app.post("/api/agent/price", wrap(async (req, res) => {
  if (!x402) throw httpError(503, "x402 is off on this copy. Try it on the testnet copy.");
  const k = String(req.body?.apiKey || "");
  if (!/^rk_[A-Za-z0-9]{3,32}$/.test(k)) throw httpError(400, "API keys look like rk_ followed by 3-32 letters or digits.");
  const raw = req.body?.price;
  if (raw === null || raw === "" || raw === undefined) delete store.keyPrices[k];
  else {
    let units;
    try { units = toUnits(String(raw), TOKENS[0].decimals); } catch { throw httpError(400, "Give the price as a number, e.g. 0.02"); }
    if (units <= 0n) throw httpError(400, "The price must be more than zero.");
    if (units > X402_MAX) throw httpError(400, `Keep it at or under ${fmtUnits(X402_MAX, TOKENS[0].decimals)} ${TOKENS[0].symbol} per call: that's the demo agent's budget.`);
    store.keyPrices[k] = String(units);
  }
  store.save();
  send(res, { apiKey: k, price: priceFor(k), defaultPrice: X402_PRICE, custom: store.keyPrices[k] != null, token: TOKENS[0].symbol });
}));

// ------------------------------------------------------------------ cross-chain deposits (CCTP)
const cctpToken = () => TOKENS.find((t) => t.contract === cctp.config.usdc);
app.post("/api/cctp/quote", wrap(async (req, res) => {
  if (!cctpToken()) throw httpError(404, "This vault doesn't take USDC, so cross-chain deposits are off.");
  const inv = books.invoices.get(String(req.body?.invoiceId || ""));
  if (!inv) throw httpError(404, "No invoice with that id.");
  if (inv.token !== cctp.config.usdc) throw httpError(400, "Cross-chain deposits arrive as USDC, so they can pay USDC invoices only.");
  try { send(res, await cctp.quote(inv, req.body?.source)); } catch (e) { throw httpError(e.status || 502, e.message); }
}));
app.post("/api/cctp/track", wrap(async (req, res) => {
  const inv = req.body?.invoiceId ? books.invoices.get(String(req.body.invoiceId)) : null;
  try { send(res, cctp.track({ burnTx: String(req.body?.burnTx || ""), sourceKey: req.body?.source, invoiceId: inv?.id, customerId: inv?.customerId })); }
  catch (e) { throw httpError(e.status || 400, e.message); }
}));
app.get("/api/cctp/:burnTx", (req, res) => {
  const j = cctp.view(req.params.burnTx);
  if (!j) return res.status(404).json({ error: "Not following that burn." });
  send(res, j);
});

// Issuer controls on each classic asset the vault accepts. A business holding customer money should know
// whether the issuer can freeze balances (auth_revocable) or take them back (auth_clawback_enabled).
const KNOWN_ISSUERS = { USDC: { mainnet: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" } };
const HORIZON = DEPLOYMENT.network === "mainnet" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org";
const issuerFlags = {};
async function loadIssuerFlags() {
  for (const t of TOKENS) {
    const issuer = t.assetIssuer || t.issuer || KNOWN_ISSUERS[t.symbol]?.[DEPLOYMENT.network];
    if (!issuer) continue;
    try {
      const r = await fetch(`${HORIZON}/accounts/${issuer}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const f = (await r.json()).flags || {};
      issuerFlags[t.contract] = { issuer, freeze: Boolean(f.auth_revocable), clawback: Boolean(f.auth_clawback_enabled), allowlist: Boolean(f.auth_required), immutable: Boolean(f.auth_immutable) };
      if (f.auth_clawback_enabled) console.warn(`[cubby] ${t.symbol}: the issuer can claw back balances (auth_clawback_enabled).`);
    } catch {}
  }
}
loadIssuerFlags();

app.get("/api/config", (_req, res) => send(res, {
  operator: operator.enabled ? { model: operator.model, readOnly: !admin } : null,
  // Where the docs assistant answers: this copy, or the other network's copy when this one has no model key.
  assist: assist.enabled ? { url: "", model: assist.model } : (DEPLOYMENT.network === "mainnet" && process.env.CUBBY_TESTNET_URL ? { url: process.env.CUBBY_TESTNET_URL.replace(/\/$/, ""), remote: true } : null),
  network: DEPLOYMENT.network, networkPassphrase: NETWORK, vault: VAULT, explorer: EXPLORER, tokens: TOKENS.map((t) => (issuerFlags[t.contract] ? { ...t, issuerFlags: issuerFlags[t.contract] } : t)),
  cctp: cctpToken() ? { usdc: cctp.config.usdc, forwarder: cctp.config.forwarder, relays: Boolean(admin), sources: cctp.sources.map(({ key, name, chainId, usdc, tokenMessenger, explorer, faucet, rpcUrl }) => ({ key, name, chainId, usdc, tokenMessenger, explorer, faucet, rpcUrl })) } : null,
  readOnly: !admin, x402: x402 ? { network: x402.caip, price: X402_PRICE, token: TOKENS[0].symbol } : null, faucet: DEPLOYMENT.network !== "mainnet" ? { xlm: true, tokens: demoPayer ? TOKENS.filter((t) => t.issuer).map((t) => t.symbol) : [] } : null, admin: ADMIN_ADDRESS, approver: approver?.publicKey() ?? DEPLOYMENT.approver,
  demoPayer: demoPayer?.publicKey() ?? null, vaultUrl: `${EXPLORER}/contract/${VAULT}`,
  pq: pqPublic(),
  // Testnet only: a published approver key so anyone can try the approver device. Never on mainnet.
  demoApproverSeed: DEPLOYMENT.network !== "mainnet" ? DEPLOYMENT.demoApproverSeed || null : null,
  // The same app on the other network, for the Mainnet / Testnet switch.
  links: { mainnet: process.env.CUBBY_MAINNET_URL || null, testnet: process.env.CUBBY_TESTNET_URL || null },
}));

app.get("/api/overview", wrap(async (_req, res) => {
  const balances = await Promise.all(TOKENS.map(async (t) => ({ token: t.symbol, vault: await vaultBalance(t.contract), treasury: await treasuryBalance(t.contract) })));
  const invoices = [...books.invoices.values()];
  send(res, {
    balances,
    customers: books.customers.size,
    invoices: {
      open: invoices.filter((i) => i.status === "open").length,
      partial: invoices.filter((i) => i.status === "partial").length,
      paid: invoices.filter((i) => i.status === "paid").length,
    },
    unattributed: books.unattributed.length,
    // Per token: everything customers have paid in, and what open invoices still need.
    totals: TOKENS.map((t) => {
      let received = 0n, outstanding = 0n;
      for (const c of books.customers.values()) received += books.balance(c.id, t.contract).received;
      for (const i of invoices) if (i.token === t.contract && (i.status === "open" || i.status === "partial")) outstanding += i.amount - i.paid;
      return { token: t.symbol, decimals: t.decimals, received, outstanding };
    }),
    ledger: latestLedger,
    activity: store.activity.slice(0, 50),
  });
}));

app.get("/api/customers", (_req, res) => send(res, [...books.customers.values()].map(customerView)));

app.post("/api/customers", wrap(async (req, res) => {
  const label = String(req.body?.label || "").trim();
  if (!label) throw httpError(400, "A customer needs a name");
  billing.check("customers", books.customers.size);
  const c = books.addCustomer(label.slice(0, 80));
  store.save();
  send(res, customerView(c), 201);
}));

app.get("/api/customers/:id", wrap(async (req, res) => {
  const c = books.customers.get(req.params.id);
  if (!c) throw httpError(404, "No such customer");
  send(res, {
    ...customerView(c),
    statement: books.statementFor(c.id).map((l) => ({ ...l, tokenSymbol: tokenBy(l.token)?.symbol, explorer: txUrl(l.txHash) })).reverse(),
    invoices: books.invoicesFor(c.id).map(invoiceView).reverse(),
  });
}));

app.post("/api/invoices", wrap(async (req, res) => {
  const { customerId, token = TOKENS[0].symbol, amount, memo } = req.body || {};
  const t = tokenBy(token);
  if (!t) throw httpError(400, `Unknown token ${token}`);
  if (!books.customers.has(String(customerId))) throw httpError(404, "No such customer");
  const units = toUnits(amount, t.decimals);
  if (units <= 0n) throw httpError(400, "An invoice needs an amount above zero.");
  billing.check("invoicesPerMonth", billing.used("invoices"));
  const { invoice, effects } = books.addInvoice({ customerId: String(customerId), token: t.contract, amount: units, memo: memo ? String(memo).slice(0, 140) : undefined });
  billing.use("invoices");
  record([{ type: "invoice.created", invoiceId: invoice.id, customerId: invoice.customerId, token: t.contract, amount: invoice.amount }, ...effects]);
  send(res, invoiceView(invoice), 201);
}));

app.get("/api/invoices/:id", wrap(async (req, res) => {
  const inv = books.invoices.get(req.params.id);
  if (!inv) throw httpError(404, "No such invoice");
  send(res, invoiceView(inv));
}));

app.post("/api/invoices/:id/void", wrap(async (req, res) => {
  if (!books.invoices.has(req.params.id)) throw httpError(404, "No such invoice");
  books.voidInvoice(req.params.id);
  record([{ type: "invoice.voided", invoiceId: req.params.id }]);
  send(res, invoiceView(books.invoices.get(req.params.id)));
}));

/** Pay an invoice from the demo payer, so anyone can try Cubby without a wallet. */
app.post("/api/pay/demo", wrap(async (req, res) => {
  if (!demoPayer) throw httpError(400, "No demo payer configured");
  const inv = books.invoices.get(String(req.body?.invoiceId));
  if (!inv) throw httpError(404, "No such invoice");
  const t = tokenBy(inv.token);
  const amount = req.body?.amount ? toUnits(req.body.amount, t.decimals) : inv.amount - inv.paid;
  if (amount <= 0n) throw httpError(400, "Nothing left to pay");
  const r = await net.invoke({
    source: demoPayer, contractId: inv.token, method: "transfer",
    args: [nativeToScVal(demoPayer.publicKey(), { type: "address" }), nativeToScVal(cubbyAddress(VAULT, inv.customerId), { type: "address" }), nativeToScVal(amount, { type: "i128" })],
  });
  const { effects } = await watcher.poll();
  send(res, { hash: r.hash, explorer: txUrl(r.hash), effects, invoice: invoiceView(books.invoices.get(inv.id)) });
}));

/** Build an unsigned payment for a browser wallet. */
app.post("/api/pay/build", wrap(async (req, res) => {
  const { invoiceId, from, amount: amt } = req.body || {};
  const inv = books.invoices.get(String(invoiceId));
  if (!inv) throw httpError(404, "No such invoice");
  if (!StrKey.isValidEd25519PublicKey(String(from))) throw httpError(400, "Connect a Stellar wallet first");
  const t = tokenBy(inv.token);
  const amount = amt ? toUnits(amt, t.decimals) : inv.amount - inv.paid;
  if (inv.status === "paid") throw httpError(409, "This invoice is already paid.");
  if (inv.status === "void") throw httpError(409, "This invoice was cancelled.");
  const acct = await net.server.getAccount(from).catch(() => {
    throw httpError(400, DEPLOYMENT.network === "mainnet" ? "This wallet has no XLM on mainnet yet. Fund it first." : "This wallet isn't funded on testnet yet.", { needsXlm: DEPLOYMENT.network !== "mainnet" });
  });
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(new Contract(inv.token).call("transfer",
      nativeToScVal(from, { type: "address" }), nativeToScVal(cubbyAddress(VAULT, inv.customerId), { type: "address" }), nativeToScVal(amount, { type: "i128" })))
    .setTimeout(300).build();
  const prepared = await net.server.prepareTransaction(tx).catch((e) => {
    const msg = String(e.message);
    // Stellar asset contract errors: #13 no trustline, #10 balance too low.
    if (/Error\(Contract, #13\)/.test(msg)) throw httpError(400, `This wallet can't hold ${t.symbol} yet.`, { needsTrustline: Boolean(t.issuer && demoPayer), token: t.symbol });
    if (/Error\(Contract, #10\)/.test(msg)) throw httpError(400, `This wallet doesn't have enough ${t.symbol} for this invoice.`, { needsFunds: Boolean(t.issuer && demoPayer), token: t.symbol });
    throw httpError(400, `Can't build the payment: ${msg}`);
  });
  send(res, { xdr: prepared.toXDR(), networkPassphrase: NETWORK });
}));

/**
 * Testnet only: a transaction that adds the token's trustline to the visitor's wallet and has the
 * demo payer send them some, so judges can pay from their own wallet. The demo payer signs here;
 * the wallet adds its own signature.
 */
/** Testnet only: fund a new wallet with test XLM through Friendbot. */
app.post("/api/faucet/xlm", wrap(async (req, res) => {
  if (DEPLOYMENT.network === "mainnet") throw httpError(400, "No faucet on mainnet");
  const address = String(req.body?.address || "").trim();
  if (!StrKey.isValidEd25519PublicKey(address)) throw httpError(400, "That doesn't look like a Stellar address (it should start with G)");
  const funded = await net.server.getAccount(address).then(() => true, () => false);
  if (funded) return send(res, { already: true });
  const r = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(address)}`);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw httpError(502, `Friendbot said no: ${body.detail || r.statusText}`);
  send(res, { hash: body.hash || body.id, explorer: body.hash ? txUrl(body.hash) : null });
}));

app.post("/api/faucet/build", wrap(async (req, res) => {
  if (DEPLOYMENT.network === "mainnet") throw httpError(400, "No faucet on mainnet");
  if (!demoPayer) throw httpError(400, "No demo payer configured");
  const from = String(req.body?.from || "");
  if (!StrKey.isValidEd25519PublicKey(from)) throw httpError(400, "Connect a Stellar wallet first");
  const t = TOKENS.find((x) => x.symbol === req.body?.token && x.issuer);
  if (!t) throw httpError(400, "That token has no faucet");
  const acct = await net.server.getAccount(from).catch(() => { throw httpError(400, "That wallet account isn't funded on testnet yet. Fund it with Friendbot first."); });
  const asset = new Asset(t.symbol, t.issuer);
  const tx = new TransactionBuilder(acct, { fee: String(Number(BASE_FEE) * 2), networkPassphrase: NETWORK })
    .addOperation(Operation.changeTrust({ asset }))
    .addOperation(Operation.payment({ source: demoPayer.publicKey(), destination: from, asset, amount: "1000" }))
    .setTimeout(300).build();
  tx.sign(demoPayer);
  send(res, { xdr: tx.toXDR(), networkPassphrase: NETWORK, amount: "1000", token: t.symbol });
}));

app.post("/api/pay/submit", wrap(async (req, res) => {
  const tx = TransactionBuilder.fromXDR(String(req.body?.xdr), NETWORK);
  const r = await net.send(tx);
  const { effects } = await watcher.poll();
  send(res, { hash: r.hash, explorer: txUrl(r.hash), effects });
}));

app.post("/api/customers/:id/refund", wrap(async (req, res) => {
  const c = books.customers.get(req.params.id);
  if (!c) throw httpError(404, "No such customer");
  const t = tokenBy(req.body?.token || TOKENS[0].symbol);
  const to = req.body?.to || store.lastPayer[`${c.id}|${t.contract}`];
  if (!to) throw httpError(400, "No payer on record to refund. Give a destination address.");
  const r = await outflow({ method: "refund", token: t.contract, customerId: c.id, to, amount: toUnits(req.body?.amount, t.decimals), approve: !!req.body?.approve });
  send(res, r);
}));

app.post("/api/customers/:id/payout", wrap(async (req, res) => {
  const c = books.customers.get(req.params.id);
  if (!c) throw httpError(404, "No such customer");
  const t = tokenBy(req.body?.token || TOKENS[0].symbol);
  if (!req.body?.to) throw httpError(400, "Give a destination address");
  send(res, await outflow({ method: "payout", token: t.contract, customerId: c.id, to: req.body.to, amount: toUnits(req.body?.amount, t.decimals), approve: !!req.body?.approve }));
}));

app.post("/api/sweep", wrap(async (req, res) => {
  const t = tokenBy(req.body?.token || TOKENS[0].symbol);
  const to = req.body?.to || ADMIN_ADDRESS;
  send(res, await outflow({ method: "sweep", token: t.contract, to, amount: toUnits(req.body?.amount, t.decimals), approve: !!req.body?.approve }));
}));

// Approval requests for the post-quantum approver device.
app.get("/api/approvals", (_req, res) => send(res, [...approvals.values()].filter((a) => a.status === "pending").map(approvalView).reverse()));
app.get("/api/approvals/:id", wrap(async (req, res) => {
  const a = approvals.get(req.params.id);
  if (!a) throw httpError(404, "That approval request has expired or doesn't exist.");
  send(res, approvalView(a));
}));
app.post("/api/approvals/:id/reject", wrap(async (req, res) => {
  const a = approvals.get(req.params.id);
  if (!a || a.status !== "pending") throw httpError(404, "No pending request with that id.");
  a.status = "rejected";
  for (const c of sseClients) c.write(`event: approval\ndata: ${json(approvalView(a))}\n\n`);
  send(res, approvalView(a));
}));
app.post("/api/approvals/:id/sign", wrap(async (req, res) => {
  const a = approvals.get(req.params.id);
  if (!a || a.status !== "pending") throw httpError(404, "No pending request with that id.");
  const sig = Buffer.from(String(req.body?.signature || ""), "hex");
  if (sig.length !== 3309) throw httpError(400, "That isn't an ML-DSA-65 signature.");
  const pq = await pqStatus(true);
  if (!pq.registered) throw httpError(409, "The vault has no post-quantum approver registered.");
  const msg = outflowMessage({ vault: VAULT, nonce: a.nonce, action: a.method, token: a.token, to: a.to, amount: a.amount, customerId: a.customerId ?? 0 });
  if (!pqVerify(sig, msg, Buffer.from(pq.publicKey, "hex"))) throw httpError(403, "That signature isn't from the vault's post-quantum approver key.");
  a.status = "submitting";
  try {
    const r = await submitOutflow(a, xdr.ScVal.scvBytes(sig));
    store.pqTxs = [r.hash, ...(store.pqTxs || [])].slice(0, 200);
    store.save();
    a.status = "done";
    a.result = { hash: r.hash, explorer: txUrl(r.hash) };
    if (a.billing) { try { billingDone(a.billing, r.hash); } catch (e) { console.warn("[cubby] billing:", e.message); } }
  } catch (e) {
    if (isTransient(e)) {
      // Stellar's RPC was overloaded and nothing reached the ledger: the nonce is unused, so the
      // same request can simply be approved again.
      a.status = "pending";
      a.error = "Stellar's network was busy and the payout wasn't sent. Approve again in a moment.";
    } else {
      a.status = "failed";
      a.error = outflowError(e).message;
    }
  }
  for (const c of sseClients) c.write(`event: approval\ndata: ${json(approvalView(a))}\n\n`);
  if (a.status !== "done") throw httpError(a.status === "pending" ? 503 : 409, a.error);
  send(res, approvalView(a));
}));

app.get("/api/activity", (_req, res) => send(res, store.activity.slice(0, 100)));

app.get("/api/stream", (req, res) => {
  res.set({ "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  res.flushHeaders();
  res.write(": connected\n\n");
  sseClients.add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 20000);
  req.on("close", () => { clearInterval(ping); sseClients.delete(res); });
});

app.get("/api/webhooks", (_req, res) => send(res, store.webhooks.map(({ secret, ...h }) => h)));
app.post("/api/webhooks", wrap(async (req, res) => {
  const url = String(req.body?.url || "");
  try { await checkWebhookUrl(url); } catch (e) { throw httpError(400, e.message); }
  billing.check("webhooks", store.webhooks.length);
  const hook = { id: crypto.randomUUID(), url, secret: crypto.randomBytes(24).toString("hex"), createdAt: new Date().toISOString() };
  store.webhooks.push(hook);
  store.save();
  send(res, hook, 201); // the secret is shown once
}));

app.get("/qr.svg", wrap(async (req, res) => {
  const d = String(req.query.d || "").slice(0, 200);
  if (!d) throw httpError(400, "Nothing to encode");
  res.type("image/svg+xml").set("cache-control", "public, max-age=86400")
    .send(await QRCode.toString(d, { type: "svg", margin: 1, color: { dark: "#17181C", light: "#FCFBF8" } }));
}));

app.post("/api/sync", wrap(async (_req, res) => send(res, await watcher.poll())));

app.use(express.static(path.join(here, "..", "public"), { extensions: ["html"] }));
app.get("/pay/:id", (_req, res) => res.sendFile(path.join(here, "..", "public", "pay.html")));

// ------------------------------------------------------------------ start
if (!books.customers.size) {
  // A few customers so the dashboard isn't empty on first run.
  const a = books.addCustomer("Northwind Studio");
  books.addCustomer("Atlas Analytics");
  books.addCustomer("Research agent (API key rk_7f2)");
  // On mainnet the sample invoice is real money, so keep it tiny.
  const mainnet = DEPLOYMENT.network === "mainnet";
  books.addInvoice({ customerId: a.id, token: TOKENS[0].contract, amount: toUnits(mainnet ? "0.10" : "120", TOKENS[0].decimals), memo: mainnet ? "Try Cubby with 10 cents" : "December design retainer" });
  store.save();
}

// Heartbeat: the latest ledger, so the dashboard can show the chain moving under it.
async function pulse() {
  try {
    latestLedger = (await net.server.getLatestLedger()).sequence;
    for (const c of sseClients) c.write(`event: ledger\ndata: ${latestLedger}\n\n`);
  } catch { /* RPC hiccup: try again next beat */ }
}
// ------------------------------------------------------------------ Vault Lab (testnet only)
// Real attacks on the live vault: each is refused by the contract and recorded on chain. See lab.js.
let lab = null;
async function getLab() {
  if (DEPLOYMENT.network === "mainnet") return null;
  if (lab) return lab;
  const pq = await pqStatus(true);
  lab = createLab({
    server: net.server, passphrase: NETWORK, vault: VAULT, tokens: TOKENS.map((t) => t.contract).filter(Boolean), admin,
    outsider: demoPayer || approver || null, demoSeed: DEPLOYMENT.demoApproverSeed, onChainKeyHex: pq.publicKey,
    dataDir: DATA_DIR, txUrl,
  });
  if (!lab.available) { const l = lab; lab = null; return l; } // check again next time
  return lab;
}
app.get("/api/lab", wrap(async (_req, res) => {
  const l = await getLab();
  if (!l) throw httpError(404, "The Vault Lab runs on the testnet copy only.");
  send(res, { ...l.view(), network: DEPLOYMENT.network, explorer: EXPLORER });
}));
app.post("/api/lab/:id/run", wrap(async (req, res) => {
  const l = await getLab();
  if (!l) throw httpError(404, "The Vault Lab runs on the testnet copy only.");
  try { send(res, await l.run(req.params.id)); } catch (e) { throw httpError(e.status || 502, e.message); }
}));

// ------------------------------------------------------------------ billing: Cubby's own business model
const fmtTok = (v, t) => fmtUnits(v, t?.decimals ?? 7);
function billingView() {
  return {
    ...billing.view({ counts: { customers: books.customers.size, webhooks: store.webhooks.length }, fmt: fmtTok, feeAddress: FEE_ADDRESS, explorer: EXPLORER }),
    feeAccount: FEE_ACCOUNT, merchantId: MERCHANT_ID, canPay: !!admin && !!FEE_ADDRESS, network: DEPLOYMENT.network, payToken: TOKENS[0].symbol,
  };
}
/** Fees and plan charges leave the vault as a normal sweep to Cubby's fee address, so the vault's
 *  rules (threshold, daily cap, post-quantum approval) bind Cubby too. */
async function billingOutflow(token, amount, tag) {
  if (!admin) throw httpError(503, "This copy is read-only, so billing is shown but never charged here. Try upgrading on the testnet copy.");
  if (!FEE_ADDRESS) throw httpError(503, "No Cubby fee account is configured for this copy.");
  try {
    const r = await outflow({ method: "sweep", token, to: FEE_ADDRESS, amount, approve: false });
    billingDone(tag, r.hash);
    return { ...r, billing: billingView() };
  } catch (e) {
    const id = e.extra?.approval?.id;
    if (id && approvals.get(id)) approvals.get(id).billing = tag;
    throw e;
  }
}
function billingDone(tag, hash) {
  if (tag.kind === "fees") billing.settled(tag.token, tag.amount, hash);
  else billing.activate(tag.plan, { token: tag.token, amount: tag.amount, hash });
  record([{ type: tag.kind === "plan" ? "billing.plan" : "billing.fees", plan: tag.plan, token: tag.token, amount: tag.amount, txHash: hash }]);
}
app.get("/api/billing", (_req, res) => send(res, billingView()));
app.post("/api/billing/settle", wrap(async (req, res) => {
  const b = billing.state();
  const owed = (t) => BigInt(b.accrued[t.contract] || 0);
  const t = (req.body?.token && tokenBy(req.body.token)) || TOKENS.find((x) => owed(x) > 0n);
  if (!t || owed(t) <= 0n) throw httpError(400, "No Cubby fees to settle yet. They build up as payments land in your cubbies.");
  const amount = owed(t);
  send(res, await billingOutflow(t.contract, amount, { kind: "fees", token: t.contract, amount: String(amount) }));
}));
app.post("/api/billing/plan", wrap(async (req, res) => {
  const id = String(req.body?.plan || ""), p = PLANS[id];
  if (!p) throw httpError(400, "Unknown plan");
  if (id === billing.state().plan) throw httpError(400, `You're already on ${p.name}.`);
  if (!p.price) { billing.activate(id); record([{ type: "billing.plan", plan: id }]); return send(res, { billing: billingView() }); }
  if (!admin) throw httpError(503, "This copy is read-only, so billing is shown but never charged here. Try upgrading on the testnet copy.");
  const t = TOKENS[0], amount = BigInt(p.price) * 10n ** BigInt(t.decimals ?? 7);
  send(res, await billingOutflow(t.contract, amount, { kind: "plan", plan: id, token: t.contract, amount: String(amount) }));
}));

// ------------------------------------------------------------------ the operator (AI, testnet)
const operator = createOperator({ books, tokens: TOKENS, network: DEPLOYMENT.network, vault: VAULT, vaultBalance, tokenBy, toUnits, fmt: fmtUnits, readOnly: !admin });
app.post("/api/operator", wrap(async (req, res) => {
  if (!operator.enabled) throw httpError(404, "The operator isn't switched on for this copy.");
  const msg = String(req.body?.message || "").trim();
  if (!msg) throw httpError(400, "Tell the operator what to do.");
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const why = operator.allow(ip); if (why) throw httpError(429, why);
  billing.check("operatorPerMonth", billing.used("operator"));
  try { const r = await operator.ask(msg, Array.isArray(req.body?.history) ? req.body.history : []); billing.use("operator"); send(res, r); }
  catch (e) { console.warn("[cubby] operator:", e.message); throw httpError(502, "The operator couldn't reach its model just now. Try again in a moment."); }
}));

// Docs assistant: answers from the docs page only and can't move money, so it may run on mainnet.
// The other network's copy (CUBBY_MAINNET_URL / CUBBY_TESTNET_URL) may call it across origins, so a
// copy without its own model key can still offer it.
const assist = createAssist({ docsPath: path.join(here, "..", "public", "docs.html"), network: DEPLOYMENT.network, vault: VAULT, origin: PUBLIC_URL });
const assistOrigins = new Set([process.env.CUBBY_MAINNET_URL, process.env.CUBBY_TESTNET_URL, PUBLIC_URL].filter(Boolean).map((u) => { try { return new URL(u).origin; } catch { return null; } }).filter(Boolean));
app.use("/api/assist", (req, res, next) => {
  const o = req.get("origin");
  if (o && assistOrigins.has(o)) res.set({ "access-control-allow-origin": o, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "Origin" });
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.post("/api/assist", wrap(async (req, res) => {
  if (!assist.enabled) throw httpError(404, "The docs assistant isn't switched on for this copy.");
  const msg = String(req.body?.message || "").trim();
  if (!msg) throw httpError(400, "Ask a question about Cubby.");
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const why = assist.allow(ip); if (why) throw httpError(429, why);
  const p = req.body?.page || {};
  const page = { network: p.network === "mainnet" ? "mainnet" : p.network === "testnet" ? "testnet" : undefined, origin: /^https?:\/\/[\w.:-]+$/.test(String(p.origin || "")) ? String(p.origin) : undefined, vault: /^C[A-Z2-7]{55}$/.test(String(p.vault || "")) ? String(p.vault) : undefined };
  try { send(res, await assist.ask(msg, Array.isArray(req.body?.history) ? req.body.history : [], page)); }
  catch (e) { console.warn("[cubby] assist:", e.message); throw httpError(502, "The assistant couldn't reach its model just now. Try again in a moment."); }
}));

app.get("/api/status", (_req, res) => send(res, { ledger: latestLedger, network: DEPLOYMENT.network }));

/** Testnet: give every configured token its payout policy (approval threshold and daily cap) if the
 *  vault has none yet. set_policy needs the admin, the approver and, once a post-quantum key is
 *  registered, an ML-DSA-65 signature: on testnet that key is the published demo key. On mainnet the
 *  approver key stays on the owner's machine, so policies there are set with scripts/set-policies.mjs. */
async function ensureTestnetPolicies() {
  if (!admin || !approver || DEPLOYMENT.network === "mainnet") return;
  const pending = [];
  for (const t of TOKENS.filter((x) => x.policy)) {
    const p = await net.read({ source: ADMIN_ADDRESS, contractId: VAULT, method: "policy", args: [nativeToScVal(t.contract, { type: "address" })] });
    if (scValToNative(p) == null) pending.push(t);
  }
  if (!pending.length) return;
  const pq = await pqStatus(true);
  const demo = DEPLOYMENT.demoApproverSeed ? pqKeypair(Buffer.from(DEPLOYMENT.demoApproverSeed, "hex")) : null;
  if (pq.registered && (!demo || Buffer.from(demo.publicKey).toString("hex") !== pq.publicKey)) return console.log("Token policies: the demo key isn't the vault's approver key; set them with scripts/set-policies.mjs");
  for (const t of pending) {
    const unit = 10n ** BigInt(t.decimals ?? 7);
    const threshold = BigInt(t.policy.threshold) * unit, daily = BigInt(t.policy.daily) * unit;
    let sig = xdr.ScVal.scvVoid();
    if (pq.registered) {
      const nonce = BigInt(scValToNative(await net.read({ source: ADMIN_ADDRESS, contractId: VAULT, method: "pq_nonce" })));
      sig = xdr.ScVal.scvBytes(Buffer.from(pqSign(policyMessage({ vault: VAULT, nonce, token: t.contract, threshold, dailyLimit: daily }), demo.secretKey)));
    }
    const r = await net.invoke({ source: admin, signers: [approver], contractId: VAULT, method: "set_policy",
      args: [nativeToScVal(t.contract, { type: "address" }), nativeToScVal(threshold, { type: "i128" }), nativeToScVal(daily, { type: "i128" }), sig] });
    console.log(`${t.symbol} policy set: approval above ${t.policy.threshold}, ${t.policy.daily} a day (${r.hash})`);
  }
}

/** Testnet: sweeps go to the admin address by default, so make sure it can hold every issued token.
 *  A changeTrust to an existing trustline is a no-op apart from the fee. */
async function ensureTreasuryTrustlines() {
  if (!admin || DEPLOYMENT.network === "mainnet") return;
  const issued = TOKENS.filter((t) => (t.issuer || t.assetIssuer) && (t.issuer || t.assetIssuer) !== ADMIN_ADDRESS);
  if (!issued.length) return;
  const acct = await net.server.getAccount(ADMIN_ADDRESS);
  const b = new TransactionBuilder(acct, { fee: String(Number(BASE_FEE) * issued.length), networkPassphrase: NETWORK });
  for (const t of issued) b.addOperation(Operation.changeTrust({ asset: new Asset(t.assetCode || t.symbol, t.issuer || t.assetIssuer) }));
  const tx = b.setTimeout(120).build(); tx.sign(admin);
  const r = await net.send(tx);
  console.log(`Treasury holds ${issued.map((t) => t.symbol).join(", ")} (${r.hash})`);
}

/** Testnet: create Cubby's fee account and let it hold every issued token, so fee sweeps can land. */
async function ensureFeeAccount() {
  if (!feeKeys) return;
  let acct = await net.server.getAccount(feeKeys.publicKey()).catch(() => null);
  if (!acct) {
    await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(feeKeys.publicKey())}`);
    acct = await net.server.getAccount(feeKeys.publicKey());
  }
  const issued = TOKENS.filter((t) => t.issuer || t.assetIssuer);
  if (!issued.length) return;
  const b = new TransactionBuilder(acct, { fee: String(Number(BASE_FEE) * issued.length), networkPassphrase: NETWORK });
  for (const t of issued) b.addOperation(Operation.changeTrust({ asset: new Asset(t.assetCode || t.symbol, t.issuer || t.assetIssuer) }));
  const tx = b.setTimeout(120).build(); tx.sign(feeKeys);
  const r = await net.send(tx);
  console.log(`Cubby fee account ${feeKeys.publicKey()} holds ${issued.map((t) => t.symbol).join(", ")} (${r.hash})`);
}

// Registered last: unknown API routes and malformed bodies answer in JSON, without a stack trace.
app.use("/api", (_req, res) => send(res, { error: "No such endpoint" }, 404));
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  if (status >= 500) console.error("[cubby]", err);
  send(res, { error: err.type === "entity.parse.failed" ? "The request body isn't valid JSON." : status >= 500 ? "Something went wrong on the server." : err.message }, status);
});

app.listen(port, () => {
  console.log(`Cubby on :${port} · vault ${VAULT} · ${DEPLOYMENT.network}${admin ? "" : " · read-only (no CUBBY_ADMIN_SECRET)"} · ${store.kind} at ${store.file}`);
  watcher.start();
  pulse();
  setInterval(pulse, 5000);
  // One after the other: both are sent from the admin account, so they'd race for its sequence number.
  ensureTreasuryTrustlines().catch((e) => console.log(`Treasury trustlines: ${e.message}`))
    .then(() => ensureTestnetPolicies()).catch((e) => console.log(`Token policies: ${e.message}`))
    .then(() => ensureFeeAccount()).catch((e) => console.log(`Fee account: ${e.message}`));
  pqStatus(true).then((p) => console.log(`Post-quantum approver: ${p.registered ? `registered (${p.fingerprint}), key held on the approver device` : p.unknown ? "unknown (couldn't reach Stellar RPC)" : "not registered"}`));
});

export { app, books, Books };
