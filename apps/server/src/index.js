// Cubby server: REST API, live watcher on the vault, signed webhooks, dashboard and pay page.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import QRCode from "qrcode";
import {
  Asset, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { Books, Watcher, cubbyAddress, outflowMessage, pqKeypair, pqSign } from "cubby-sdk";
import { chain } from "./chain.js";
import { openStore } from "./store.js";
import { deliver } from "./webhooks.js";

const here = path.dirname(fileURLToPath(import.meta.url));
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
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");

const net = chain({ rpcUrl: RPC_URL, passphrase: NETWORK });
const store = openStore(process.env.DATA_DIR || path.join(here, "..", DEPLOYMENT.network === "mainnet" ? "data-mainnet" : "data"), DEPLOYMENT.vault);
const books = store.books;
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
function record(effects, events = []) {
  const byTx = new Map(events.map((e) => [e.txHash, e]));
  for (const fx of effects) {
    const entry = { id: crypto.randomUUID(), at: new Date().toISOString(), ...fx };
    if (fx.customerId && books.customers.has(String(fx.customerId))) entry.customerLabel = books.customers.get(String(fx.customerId)).label;
    if (fx.txHash) entry.explorer = txUrl(fx.txHash);
    if (fx.type === "payment.received") store.lastPayer[`${fx.customerId}|${fx.token}`] = fx.from;
    if (!entry.txHash && byTx.size === 1) entry.txHash = [...byTx.keys()][0];
    if (entry.txHash && store.pqTxs?.includes(entry.txHash)) entry.pq = true;
    store.activity.unshift(entry);
    for (const c of sseClients) c.write(`data: ${json(entry)}\n\n`);
    if (store.webhooks.length) void deliver(store.webhooks, entry, json);
  }
  store.activity.splice(300);
  store.save();
}

// ------------------------------------------------------------------ watcher
const watcher = new Watcher({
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
async function vaultBalance(token) {
  try {
    return scValToNative(await net.read({ source: ADMIN_ADDRESS, contractId: VAULT, method: "balance", args: [nativeToScVal(token, { type: "address" })] }));
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ post-quantum approver
// CUBBY_PQ_SEED is a 32-byte hex seed for the vault's ML-DSA-65 approver key. When the vault has a
// post-quantum approver registered, large outflows carry an ML-DSA-65 signature checked on-chain.
const pqKeys = process.env.CUBBY_PQ_SEED ? pqKeypair(Buffer.from(process.env.CUBBY_PQ_SEED, "hex")) : null;
let pqOnChain = null; // { registered, matchesServer, fingerprint }
async function pqStatus(force = false) {
  if (pqOnChain && !force) return pqOnChain;
  try {
    const key = scValToNative(await net.read({ source: ADMIN_ADDRESS, contractId: VAULT, method: "pq_approver" }));
    const fp = key ? crypto.createHash("sha256").update(Buffer.from(key)).digest("hex").slice(0, 16) : null;
    pqOnChain = {
      registered: Boolean(key),
      matchesServer: Boolean(key && pqKeys && Buffer.from(key).equals(Buffer.from(pqKeys.publicKey))),
      fingerprint: fp,
    };
  } catch {
    pqOnChain = { registered: false, matchesServer: false, fingerprint: null, unknown: true };
  }
  return pqOnChain;
}

/** Refund, payout or sweep through the vault. Above the policy threshold it needs approval:
 *  an ML-DSA-65 signature when the vault has a post-quantum approver, else the classical approver. */
async function outflow({ method, token, customerId, to, amount, approve }) {
  if (!admin) throw httpError(503, "This copy runs read-only. Set CUBBY_ADMIN_SECRET to send refunds, payouts or sweeps.");
  const pq = await pqStatus();
  const build = async (withPq) => {
    const args = [nativeToScVal(token, { type: "address" })];
    if (customerId !== undefined) args.push(nativeToScVal(BigInt(customerId), { type: "u64" }));
    args.push(nativeToScVal(to, { type: "address" }), nativeToScVal(amount, { type: "i128" }));
    if (withPq) {
      const nonce = BigInt(scValToNative(await net.read({ source: ADMIN_ADDRESS, contractId: VAULT, method: "pq_nonce" })));
      const msg = outflowMessage({ vault: VAULT, nonce, action: method, token, to, amount, customerId: customerId ?? 0 });
      args.push(xdr.ScVal.scvBytes(Buffer.from(pqSign(msg, pqKeys.secretKey))));
    } else args.push(xdr.ScVal.scvVoid());
    return args;
  };
  const usePq = approve && pq.registered && pq.matchesServer;
  try {
    const r = await net.invoke({ source: admin, contractId: VAULT, method, args: await build(usePq), signers: approve && approver && !usePq ? [approver] : [] });
    if (usePq) { store.pqTxs = [r.hash, ...(store.pqTxs || [])].slice(0, 200); store.save(); }
    setTimeout(() => watcher.poll().catch(() => {}), 1500);
    return { hash: r.hash, explorer: txUrl(r.hash), pq: usePq };
  } catch (e) {
    const msg = String(e.message);
    if (/Error\(Contract, #4\)/.test(msg)) {
      if (!pq.matchesServer) throw httpError(409, "This needs the vault's post-quantum approver, and this server doesn't hold that key.");
      throw httpError(409, "Above the approval threshold. This needs a post-quantum (ML-DSA-65) approval.", { needsApproval: true, pq: true });
    }
    if (approver && msg.includes(approver.publicKey())) throw httpError(409, "This amount is above the approval threshold. The approver must sign.", { needsApproval: true, pq: false });
    if (/Error\(Contract, #2\)/.test(msg)) throw httpError(409, "That's over the vault's daily outflow limit. It resets at midnight UTC.");
    if (/Error\(Contract, #10\)|balance is not sufficient|insufficient/i.test(msg)) throw httpError(409, "The vault doesn't hold enough of that token.");
    throw httpError(502, msg);
  }
}

// ------------------------------------------------------------------ API
const app = express();
app.use(express.json());

app.get("/api/config", (_req, res) => send(res, {
  network: DEPLOYMENT.network, networkPassphrase: NETWORK, vault: VAULT, explorer: EXPLORER, tokens: TOKENS,
  readOnly: !admin, faucet: DEPLOYMENT.network !== "mainnet" ? { xlm: true, tokens: demoPayer ? TOKENS.filter((t) => t.issuer).map((t) => t.symbol) : [] } : null, admin: ADMIN_ADDRESS, approver: approver?.publicKey() ?? DEPLOYMENT.approver,
  demoPayer: demoPayer?.publicKey() ?? null, vaultUrl: `${EXPLORER}/contract/${VAULT}`,
  pq: pqOnChain,
  // The same app on the other network, for the Mainnet / Testnet switch.
  links: { mainnet: process.env.CUBBY_MAINNET_URL || null, testnet: process.env.CUBBY_TESTNET_URL || null },
}));

app.get("/api/overview", wrap(async (_req, res) => {
  const balances = await Promise.all(TOKENS.map(async (t) => ({ token: t.symbol, vault: await vaultBalance(t.contract) })));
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
  const { invoice, effects } = books.addInvoice({ customerId: String(customerId), token: t.contract, amount: toUnits(amount, t.decimals), memo: memo ? String(memo).slice(0, 140) : undefined });
  record([{ type: "invoice.created", invoiceId: invoice.id, customerId: invoice.customerId, token: t.contract, amount: invoice.amount }, ...effects]);
  send(res, invoiceView(invoice), 201);
}));

app.get("/api/invoices/:id", wrap(async (req, res) => {
  const inv = books.invoices.get(req.params.id);
  if (!inv) throw httpError(404, "No such invoice");
  send(res, invoiceView(inv));
}));

app.post("/api/invoices/:id/void", wrap(async (req, res) => {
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
  if (!/^https?:\/\//.test(url)) throw httpError(400, "Give an http(s) URL");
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

const port = Number(process.env.PORT) || 3000;
// Heartbeat: the latest ledger, so the dashboard can show the chain moving under it.
async function pulse() {
  try {
    latestLedger = (await net.server.getLatestLedger()).sequence;
    for (const c of sseClients) c.write(`event: ledger\ndata: ${latestLedger}\n\n`);
  } catch { /* RPC hiccup: try again next beat */ }
}
app.get("/api/status", (_req, res) => send(res, { ledger: latestLedger, network: DEPLOYMENT.network }));

app.listen(port, () => {
  console.log(`Cubby on :${port} · vault ${VAULT} · ${DEPLOYMENT.network}${admin ? "" : " · read-only (no CUBBY_ADMIN_SECRET)"}`);
  watcher.start();
  pulse();
  setInterval(pulse, 5000);
  pqStatus(true).then((p) => console.log(`Post-quantum approver: ${p.registered ? `registered (${p.fingerprint})${p.matchesServer ? ", server holds the key" : ""}` : "not registered"}`));
});

export { app, books, Books };
