// Persists the books, the RPC cursor, the activity feed, webhooks and approvals in SQLite
// (node:sqlite, WAL mode, every save in one transaction). Customers, invoices and activity are
// real tables you can query; the reconciliation engine's internal positions are stored alongside.
// On Node versions without node:sqlite it falls back to one JSON file.
import fs from "node:fs";
import path from "node:path";
import { Books } from "cubby-sdk";

const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);

/** `vault` scopes the state: pointing the server at a new vault starts fresh books (old data is kept). */
export async function openStore(dir, vault) {
  fs.mkdirSync(dir, { recursive: true });
  let sqlite = null;
  try {
    // node:sqlite prints an "experimental" warning once; silence just that one.
    const emit = process.emitWarning;
    process.emitWarning = (w, ...a) => (String(w).includes("SQLite") ? undefined : emit.call(process, w, ...a));
    sqlite = await import("node:sqlite");
    process.emitWarning = emit;
  } catch { /* Node without node:sqlite */ }
  return sqlite ? openSqlite(sqlite, dir, vault) : openJson(dir, vault);
}

function openSqlite({ DatabaseSync }, dir, vault) {
  const file = path.join(dir, "cubby.db");
  // During a redeploy the old instance may still hold the volume for a moment: wait for it.
  const db = new DatabaseSync(file, { timeout: 15000 });
  db.exec(`
    PRAGMA busy_timeout = 15000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, label TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, token TEXT NOT NULL, amount TEXT NOT NULL, paid TEXT NOT NULL,
      status TEXT NOT NULL, memo TEXT, created_at TEXT NOT NULL, paid_at TEXT);
    CREATE INDEX IF NOT EXISTS invoices_customer ON invoices (customer_id);
    CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, at TEXT NOT NULL, type TEXT NOT NULL, customer_id TEXT, tx_hash TEXT, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS activity_at ON activity (at);
    CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL, created_at TEXT NOT NULL, last_status TEXT);
    CREATE TABLE IF NOT EXISTS last_payer (key TEXT PRIMARY KEY, address TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pq_txs (hash TEXT PRIMARY KEY, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS api_keys (key TEXT PRIMARY KEY, customer_id TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cctp_jobs (burn_tx TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS x402_payments (tx_hash TEXT PRIMARY KEY, api_key TEXT NOT NULL, amount TEXT NOT NULL, payer TEXT, at TEXT NOT NULL);
  `);
  const getMeta = (k) => db.prepare("SELECT value FROM meta WHERE key = ?").get(k)?.value ?? null;
  const setMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");

  // A different vault means different books: archive this database and start a new one.
  const savedVault = getMeta("vault");
  if (vault && savedVault && savedVault !== vault) {
    const hooks = db.prepare("SELECT * FROM webhooks").all();
    db.close();
    for (const ext of ["", "-wal", "-shm"]) if (fs.existsSync(file + ext)) fs.renameSync(file + ext, path.join(dir, `cubby.${savedVault.slice(0, 8)}.db${ext}`));
    console.log(`[cubby] new vault ${vault}: previous data kept as cubby.${savedVault.slice(0, 8)}.db`);
    const fresh = openSqlite({ DatabaseSync }, dir, vault);
    for (const h of hooks) fresh.webhooks.push({ id: h.id, url: h.url, secret: h.secret, createdAt: h.created_at });
    fresh.save();
    return fresh;
  }

  // One-time import from the JSON file earlier versions used.
  const legacy = path.join(dir, "state.json");
  if (!getMeta("books") && fs.existsSync(legacy)) {
    const s = JSON.parse(fs.readFileSync(legacy, "utf8"));
    if (!vault || !s.vault || s.vault === vault) {
      db.exec("BEGIN");
      if (s.books) setMeta.run("books", s.books);
      if (s.cursor) setMeta.run("cursor", s.cursor);
      for (const a of s.activity || []) db.prepare("INSERT OR IGNORE INTO activity VALUES (?, ?, ?, ?, ?, ?)").run(a.id, a.at, a.type, a.customerId ? String(a.customerId) : null, a.txHash || null, JSON.stringify(a, big));
      for (const h of s.webhooks || []) db.prepare("INSERT OR IGNORE INTO webhooks VALUES (?, ?, ?, ?, ?)").run(h.id, h.url, h.secret, h.createdAt, null);
      for (const [k, v] of Object.entries(s.lastPayer || {})) db.prepare("INSERT OR REPLACE INTO last_payer VALUES (?, ?)").run(k, v);
      for (const h of s.pqTxs || []) db.prepare("INSERT OR IGNORE INTO pq_txs VALUES (?, ?)").run(h, new Date().toISOString());
      db.exec("COMMIT");
      fs.renameSync(legacy, `${legacy}.imported`);
      console.log("[cubby] imported state.json into SQLite");
    }
  }
  setMeta.run("vault", vault || "");

  const booksJson = getMeta("books");
  let books = booksJson ? Books.fromJSON(booksJson) : new Books();
  const fresh = !booksJson;
  // Books rules v2: a refund larger than the credit no longer carries a debt into the next payment.
  // Rebuild books stored under the old rules once.
  if (!fresh && getMeta("books_rules") !== "2" && typeof books.replay === "function") {
    books = books.replay();
    setMeta.run("books", books.toJSON());
    console.log("[cubby] books rebuilt under rules v2");
  }
  setMeta.run("books_rules", "2");
  let cursor = getMeta("cursor");
  const activity = db.prepare("SELECT data FROM activity ORDER BY at DESC LIMIT 300").all().map((r) => JSON.parse(r.data));
  const stored = new Set(activity.map((a) => a.id));
  const webhooks = db.prepare("SELECT * FROM webhooks ORDER BY created_at").all()
    .map((h) => ({ id: h.id, url: h.url, secret: h.secret, createdAt: h.created_at, lastStatus: h.last_status ?? undefined }));
  const lastPayer = Object.fromEntries(db.prepare("SELECT key, address FROM last_payer").all().map((r) => [r.key, r.address]));
  let pqTxs = db.prepare("SELECT hash FROM pq_txs ORDER BY at DESC").all().map((r) => r.hash);
  const apiKeys = Object.fromEntries(db.prepare("SELECT key, customer_id FROM api_keys").all().map((r) => [r.key, r.customer_id]));
  const cctp = Object.fromEntries(db.prepare("SELECT burn_tx, data FROM cctp_jobs").all().map((r) => [r.burn_tx, JSON.parse(r.data)]));
  let billing = JSON.parse(getMeta("billing") || "null");
  let keyPrices = JSON.parse(getMeta("keyPrices") || "{}");

  const q = {
    customer: db.prepare("INSERT INTO customers VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET label = excluded.label"),
    invoice: db.prepare(`INSERT INTO invoices VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      paid = excluded.paid, status = excluded.status, paid_at = excluded.paid_at`),
    activity: db.prepare("INSERT OR IGNORE INTO activity VALUES (?, ?, ?, ?, ?, ?)"),
    webhook: db.prepare("INSERT INTO webhooks VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_status = excluded.last_status"),
    payer: db.prepare("INSERT INTO last_payer VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET address = excluded.address"),
    pq: db.prepare("INSERT OR IGNORE INTO pq_txs VALUES (?, ?)"),
    apiKey: db.prepare("INSERT OR IGNORE INTO api_keys VALUES (?, ?, ?)"),
    x402: db.prepare("INSERT OR IGNORE INTO x402_payments VALUES (?, ?, ?, ?, ?)"),
    cctp: db.prepare("INSERT INTO cctp_jobs VALUES (?, ?) ON CONFLICT(burn_tx) DO UPDATE SET data = excluded.data"),
    trim: db.prepare("DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY at DESC LIMIT 2000)"),
  };

  function flush() {
    db.exec("BEGIN");
    try {
      setMeta.run("books", books.toJSON());
      if (cursor) setMeta.run("cursor", cursor);
      if (billing) setMeta.run("billing", JSON.stringify(billing));
      setMeta.run("keyPrices", JSON.stringify(keyPrices));
      for (const c of books.customers.values()) q.customer.run(c.id, c.label, c.createdAt);
      for (const i of books.invoices.values()) q.invoice.run(i.id, i.customerId, i.token, String(i.amount), String(i.paid), i.status, i.memo ?? null, i.createdAt, i.paidAt ?? null);
      for (const a of activity) {
        if (stored.has(a.id)) continue;
        q.activity.run(a.id, a.at, a.type, a.customerId ? String(a.customerId) : null, a.txHash || null, JSON.stringify(a, big));
        stored.add(a.id);
      }
      for (const h of webhooks) q.webhook.run(h.id, h.url, h.secret, h.createdAt, h.lastStatus == null ? null : String(h.lastStatus));
      for (const [k, v] of Object.entries(lastPayer)) q.payer.run(k, v);
      for (const h of pqTxs) q.pq.run(h, new Date().toISOString());
      for (const [k, c] of Object.entries(apiKeys)) q.apiKey.run(k, c, new Date().toISOString());
      for (const [k, j] of Object.entries(cctp)) q.cctp.run(k, JSON.stringify(j));
      q.trim.run();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      console.error("[cubby] save failed:", e.message);
    }
  }
  let pending;
  const save = () => { clearTimeout(pending); pending = setTimeout(flush, 50); };
  process.once("SIGTERM", () => { clearTimeout(pending); flush(); db.close(); process.exit(0); });

  return {
    kind: "sqlite",
    file,
    books,
    get cursor() { return cursor; },
    set cursor(c) { cursor = c; save(); },
    activity,
    webhooks,
    lastPayer,
    get pqTxs() { return pqTxs; },
    set pqTxs(v) { pqTxs = v; },
    /** API key → customer id, for per-key x402 billing. */
    apiKeys,
    /** Cubby's own plan, usage and fees (see billing.js). */
    get billing() { return billing; },
    set billing(v) { billing = v; },
    /** API key → x402 price per call, in token units (string). Keys without one use the default. */
    get keyPrices() { return keyPrices; },
    /** Cross-chain (CCTP) deposits being followed, by burn transaction hash. */
    cctp,
    /** Remember an x402 payment, so the same transaction can never pay twice. */
    recordX402(txHash, apiKey, amount, payer) {
      return q.x402.run(txHash, apiKey, String(amount), payer ?? null, new Date().toISOString()).changes === 1;
    },
    x402Payments(apiKey) {
      return db.prepare("SELECT tx_hash AS txHash, amount, payer, at FROM x402_payments WHERE api_key = ? ORDER BY at DESC LIMIT 20").all(apiKey);
    },
    save,
    flush,
    fresh,
  };
}

function openJson(dir, vault) {
  const file = path.join(dir, "state.json");
  let state = { books: null, cursor: null, activity: [], webhooks: [], lastPayer: {}, pqTxs: [], apiKeys: {}, x402: [], cctp: {} };
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (vault && saved.vault && saved.vault !== vault) {
      fs.renameSync(file, path.join(dir, `state.${saved.vault.slice(0, 8)}.json`));
      state.webhooks = saved.webhooks || [];
    } else state = { ...state, ...saved };
  }
  state.vault = vault;
  let books = state.books ? Books.fromJSON(state.books) : new Books();
  const fresh = !state.books;
  if (!fresh && state.booksRules !== 2 && typeof books.replay === "function") books = books.replay();
  state.booksRules = 2;
  let pending;
  function flush() {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...state, books: books.toJSON() }, big));
    fs.renameSync(tmp, file);
  }
  const save = () => { clearTimeout(pending); pending = setTimeout(flush, 50); };
  return {
    kind: "json",
    file,
    books,
    get cursor() { return state.cursor; },
    set cursor(c) { state.cursor = c; save(); },
    activity: state.activity,
    webhooks: state.webhooks,
    lastPayer: state.lastPayer,
    get pqTxs() { return state.pqTxs; },
    set pqTxs(v) { state.pqTxs = v; },
    apiKeys: state.apiKeys,
    get billing() { return state.billing; },
    set billing(v) { state.billing = v; },
    get keyPrices() { return (state.keyPrices ||= {}); },
    cctp: state.cctp,
    recordX402(txHash, apiKey, amount, payer) {
      if (state.x402.some((p) => p.txHash === txHash)) return false;
      state.x402.unshift({ txHash, apiKey, amount: String(amount), payer, at: new Date().toISOString() });
      save();
      return true;
    },
    x402Payments: (apiKey) => state.x402.filter((p) => p.apiKey === apiKey).slice(0, 20),
    save,
    flush,
    fresh,
  };
}
