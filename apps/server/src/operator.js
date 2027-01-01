// The Cubby operator: plain-English instructions in, Cubby actions out.
//
// The model only plans. It reads a compact snapshot of the books and answers with JSON: a short
// reply plus the actions to take (create a customer, bill one, refund, sweep). This server checks
// every action against the real books before the dashboard sees it, and the dashboard runs them
// through the same endpoints a person uses. Money that leaves the vault goes through the vault's
// on-chain policy, so above the threshold the post-quantum approver still has to sign on their
// own device. The agent can't get around that, because the check happens on Stellar.
//
// Inference runs on Orbio's OpenAI-compatible gateway (ORBIO_API_KEY, ORBIO_BASE_URL, ORBIO_MODEL).

const ACTIONS = ["create_customer", "create_invoice", "refund", "sweep"];

export function createOperator({ books, tokens, network, vault, vaultBalance, tokenBy, toUnits, fmt, readOnly = false, env = process.env }) {
  const key = env.ORBIO_API_KEY, base = (env.ORBIO_BASE_URL || "https://api.orbio.so/api/v1").replace(/\/$/, ""), model = env.ORBIO_MODEL || "anthropic/claude-haiku-5.5";
  // On mainnet it runs too: this copy holds no keys, so it can read the books, add customers and
  // bill them, but refunds and sweeps are refused here and pointed at the testnet copy.
  const enabled = Boolean(key);

  // Spend guard: a few calls per minute per visitor, and a daily ceiling for the whole server.
  const perIp = new Map(); let day = new Date().toDateString(), today = 0;
  const DAILY = Number(env.CUBBY_OPERATOR_DAILY || 300), PER_MIN = 6;
  function allow(ip) {
    const d = new Date().toDateString(); if (d !== day) { day = d; today = 0; }
    if (today >= DAILY) return "The operator has reached today's limit on this demo server. Try again tomorrow.";
    const now = Date.now(), hits = (perIp.get(ip) || []).filter((t) => now - t < 60_000);
    if (hits.length >= PER_MIN) return "Slow down a little: a few instructions a minute.";
    hits.push(now); perIp.set(ip, hits); today++; return null;
  }

  async function snapshot() {
    const customers = [...books.customers.values()].map((c) => {
      const bal = tokens.map((t) => { const b = books.balance(c.id, t.contract); return b.received || b.unapplied ? `${t.symbol}: received ${fmt(b.received, t.decimals)}, credit ${fmt(b.unapplied, t.decimals)}` : null; }).filter(Boolean);
      return `#${c.id} ${c.label}${bal.length ? ` (${bal.join("; ")})` : ""}`;
    });
    const open = [...books.invoices.values()].filter((i) => i.status === "open" || i.status === "partial").map((i) => {
      const t = tokens.find((x) => x.contract === i.token), c = books.customers.get(i.customerId);
      return `${i.id} ${c?.label || `#${i.customerId}`} ${fmt(i.amount - i.paid, t.decimals)} ${t.symbol} due of ${fmt(i.amount, t.decimals)}${i.memo ? ` "${i.memo}"` : ""}`;
    });
    const held = await Promise.all(tokens.map(async (t) => { const v = await vaultBalance(t.contract).catch(() => null); return v === null ? null : `${fmt(v, t.decimals)} ${t.symbol}`; }));
    return [
      `Network: Stellar ${network}. Vault ${vault}. Tokens: ${tokens.map((t) => t.symbol).join(", ")} (default ${tokens[0].symbol}).`,
      `Held in the vault: ${held.filter(Boolean).join(", ") || "unknown"}.`,
      `Customers (${customers.length}): ${customers.join(" | ") || "none yet"}.`,
      `Open invoices (${open.length}): ${open.join(" | ") || "none"}.`,
      `Payments to the plain vault address awaiting review: ${books.unattributed.length}.`,
    ].join("\n");
  }

  const SYSTEM = `You are Cubby's operator, inside the dashboard of a business that gets paid in stablecoins on Stellar.
Cubby gives every customer their own W-address in one vault contract, so payments are matched automatically.
You turn the owner's instruction into Cubby actions, and answer questions from the books snapshot you're given.

Reply with ONLY a JSON object, no prose around it:
{"reply": "<one or two short, plain sentences to the owner>", "actions": [ ... ]}

Actions you may use (use [] when the owner only asks a question):
- {"type":"create_customer","label":"<name>"}
- {"type":"create_invoice","customer":"<customer name or #id>","amount":"<decimal>","token":"<symbol>","memo":"<optional short note>"}
- {"type":"refund","customer":"<customer name or #id>","amount":"<decimal>","token":"<symbol>"}  (goes back to the customer's last payer)
- {"type":"sweep","amount":"<decimal>","token":"<symbol>"}  (moves money out of the vault to the business's treasury)

Rules:
- Use only customers, invoices and tokens that are in the snapshot, except create_customer. If a customer to bill doesn't exist, create them first, then bill them.
- Never invent amounts. If the owner is vague about an amount or who, ask in "reply" and return no actions.
- Refunds and sweeps move real money out of the vault. The vault contract enforces a payout policy: above its threshold, the business's post-quantum approver must sign on their own device. You cannot bypass this; say so when it applies.
- At most 4 actions. Amounts are plain decimals like "250" or "0.5". Be brief and friendly.${readOnly ? `
- THIS COPY IS READ-ONLY (${network}, real money, no keys on the server). You can answer questions, create customers and create invoices. Never plan refunds or sweeps here: explain that money can't leave the vault from this copy, and that they can try refunds and sweeps with test money on the testnet copy.` : ""}`;

  function parse(text) {
    const s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
    const m = s.match(/\{[\s\S]*\}/);
    if (!m) return { reply: s.slice(0, 400), actions: [] };
    try { const j = JSON.parse(m[0].replace(/\n/g, " ")); return { reply: String(j.reply || "").slice(0, 600), actions: Array.isArray(j.actions) ? j.actions.slice(0, 4) : [] }; }
    catch {
      const r = s.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      return { reply: r ? r[1].replace(/\\(.)/g, "$1") : "I couldn't work that out. Could you say it another way?", actions: [] };
    }
  }

  // Check each planned action against the real books, and turn names into ids.
  function validate(actions) {
    const out = [], made = new Set();
    const find = (ref) => {
      const r = String(ref || "").trim().replace(/^#/, "").toLowerCase();
      if (!r) return null;
      const all = [...books.customers.values()];
      return all.find((c) => c.id === r) || all.find((c) => c.label.toLowerCase() === r) || all.find((c) => c.label.toLowerCase().includes(r)) || null;
    };
    for (const a of actions) {
      const type = String(a?.type || "");
      if (!ACTIONS.includes(type)) continue;
      if (readOnly && (type === "refund" || type === "sweep")) { out.push({ type, error: "This copy is read-only: try refunds and sweeps on testnet" }); continue; }
      if (type === "create_customer") {
        const label = String(a.label || "").trim().slice(0, 80);
        if (label && !find(label)) { out.push({ type, label }); made.add(label.toLowerCase()); }
        continue;
      }
      const t = tokenBy(a.token || tokens[0].symbol);
      if (!t) { out.push({ type, error: `Unknown token ${a.token}` }); continue; }
      let amount;
      try { amount = toUnits(String(a.amount ?? ""), t.decimals); if (amount <= 0n) throw 0; } catch { out.push({ type, error: "No clear amount" }); continue; }
      const entry = { type, token: t.symbol, amount: fmt(amount, t.decimals) };
      if (type === "sweep") { out.push(entry); continue; }
      const c = find(a.customer);
      if (c) Object.assign(entry, { customerId: c.id, customer: c.label });
      else if (made.has(String(a.customer || "").trim().toLowerCase())) Object.assign(entry, { customer: String(a.customer).trim(), pendingCustomer: true });
      else { out.push({ type, error: `No customer called ${a.customer}` }); continue; }
      if (type === "create_invoice" && a.memo) entry.memo = String(a.memo).slice(0, 140);
      out.push(entry);
    }
    return out;
  }

  async function ask(message, history = []) {
    const msgs = [{ role: "system", content: `${SYSTEM}\n\nBooks right now:\n${await snapshot()}` }];
    for (const h of history.slice(-6)) if (h && (h.role === "user" || h.role === "assistant")) msgs.push({ role: h.role, content: String(h.content).slice(0, 800) });
    msgs.push({ role: "user", content: String(message).slice(0, 600) });
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: msgs, max_tokens: 800, temperature: 0.2 }),
      signal: AbortSignal.timeout(30_000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || j.error || `Inference failed (${r.status})`);
    const plan = parse(j.choices?.[0]?.message?.content);
    return { reply: plan.reply, actions: validate(plan.actions), model };
  }

  return { enabled, model, allow, ask };
}
