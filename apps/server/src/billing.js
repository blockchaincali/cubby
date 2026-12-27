// Cubby's own business model: a small fee on every payment it reconciles, plus paid plans with
// usage limits. Nothing here can move money by itself. Fees and plan charges leave the vault as an
// ordinary sweep to Cubby's fee account, so the vault's own rules (approval threshold, daily cap,
// post-quantum approval) apply to Cubby exactly as they apply to everyone else.

export const PLANS = {
  starter: {
    id: "starter", name: "Starter", price: 0, feeBps: 50, feeCap: 5,
    blurb: "For trying Cubby and small shops.",
    limits: { customers: 25, invoicesPerMonth: 100, operatorPerMonth: 100, webhooks: 1 },
    perks: ["One vault, any Stellar stablecoin", "Hosted checkout and pay links", "Post-quantum approvals", "x402 pay-per-call API keys"],
  },
  growth: {
    id: "growth", name: "Growth", price: 49, feeBps: 20, feeCap: 2,
    blurb: "For businesses billing customers every month.",
    limits: { customers: 2500, invoicesPerMonth: null, operatorPerMonth: 2000, webhooks: 10 },
    perks: ["Everything in Starter", "10 signed webhooks", "AI operator for the whole team", "Cross-chain USDC deposits (CCTP)"],
  },
  scale: {
    id: "scale", name: "Scale", price: 299, feeBps: 10, feeCap: 1,
    blurb: "For platforms and marketplaces.",
    limits: { customers: null, invoicesPerMonth: null, operatorPerMonth: null, webhooks: null },
    perks: ["Everything in Growth", "No limits", "Lowest fee per payment", "Priority support"],
  },
};
export const PLAN_ORDER = ["starter", "growth", "scale"];

const LIMIT_TEXT = {
  customers: (n) => `${n.toLocaleString("en-US")} cubbies`,
  invoicesPerMonth: (n) => `${n.toLocaleString("en-US")} invoices a month`,
  operatorPerMonth: (n) => `${n.toLocaleString("en-US")} AI operator requests a month`,
  webhooks: (n) => `${n.toLocaleString("en-US")} webhook${n === 1 ? "" : "s"}`,
};

const month = (d = new Date()) => d.toISOString().slice(0, 7);

/** The fee on one payment, in token units: basis points of the amount, capped per payment. */
export function feeFor(plan, amount, decimals = 7) {
  const p = PLANS[plan] || PLANS.starter;
  const a = BigInt(amount);
  if (a <= 0n) return 0n;
  const fee = (a * BigInt(p.feeBps)) / 10000n;
  const cap = BigInt(p.feeCap) * 10n ** BigInt(decimals);
  return fee > cap ? cap : fee;
}

export class LimitError extends Error {
  constructor(kind, plan) {
    const p = PLANS[plan], next = PLANS[PLAN_ORDER[PLAN_ORDER.indexOf(plan) + 1]];
    const lim = p.limits[kind];
    super(`${p.name} includes ${LIMIT_TEXT[kind](lim)}.${next ? ` Upgrade to ${next.name} for ${next.limits[kind] == null ? "no limit" : LIMIT_TEXT[kind](next.limits[kind])}.` : ""}`);
    this.status = 402;
    this.extra = { upgrade: next?.id ?? null, limit: kind, plan };
  }
}

/**
 * @param {object} o
 * @param {object} o.store   persisted state; billing lives at store.billing
 * @param {object[]} o.tokens  deployment tokens
 * @param {(t: object) => boolean} [o.charged]  which tokens carry a fee (stablecoins, not XLM)
 */
export function createBilling({ store, tokens, charged = (t) => t.symbol !== "XLM", now = () => new Date() }) {
  const byContract = new Map(tokens.map((t) => [t.contract, t]));
  function state() {
    if (!store.billing) store.billing = { plan: "starter", since: now().toISOString(), month: month(now()), usage: { invoices: 0, operator: 0 }, accrued: {}, lines: [], history: [] };
    const b = store.billing;
    if (b.month !== month(now())) { b.month = month(now()); b.usage = { invoices: 0, operator: 0 }; }
    return b;
  }
  const plan = () => PLANS[state().plan] || PLANS.starter;

  /** Count a payment that just reconciled into a cubby. Returns the fee accrued (0n if none). */
  function onPayment({ token, amount, txHash, customerId, customerLabel }) {
    const t = byContract.get(token);
    if (!t || !charged(t)) return 0n;
    const b = state();
    const fee = feeFor(b.plan, amount, t.decimals ?? 7);
    if (fee <= 0n) return 0n;
    if (b.lines.some((l) => l.txHash === txHash && l.token === token && l.customerId === String(customerId))) return 0n;
    b.accrued[token] = String(BigInt(b.accrued[token] || 0) + fee);
    b.lines.unshift({ at: now().toISOString(), token, amount: String(amount), fee: String(fee), bps: plan().feeBps, txHash, customerId: String(customerId), customerLabel });
    b.lines.splice(40);
    store.save?.();
    return fee;
  }

  /** Throws a 402 LimitError when `used` already reaches the plan's limit for `kind`. */
  function check(kind, used) {
    const lim = plan().limits[kind];
    if (lim != null && used >= lim) throw new LimitError(kind, state().plan);
  }
  function use(kind) { const b = state(); b.usage[kind] = (b.usage[kind] || 0) + 1; store.save?.(); }
  function used(kind) { return state().usage[kind] || 0; }

  function settled(token, amount, hash) {
    const b = state();
    const left = BigInt(b.accrued[token] || 0) - BigInt(amount);
    b.accrued[token] = String(left > 0n ? left : 0n);
    b.history.unshift({ at: now().toISOString(), kind: "fees", token, amount: String(amount), txHash: hash });
    b.history.splice(50);
    store.save?.();
  }
  function activate(planId, { token, amount, hash } = {}) {
    if (!PLANS[planId]) throw new Error("No such plan");
    const b = state();
    const from = b.plan;
    b.plan = planId; b.since = now().toISOString();
    b.history.unshift({ at: b.since, kind: "plan", from, plan: planId, token, amount: amount != null ? String(amount) : undefined, txHash: hash });
    b.history.splice(50);
    store.save?.();
  }

  function view({ counts = {}, fmt = (v) => String(v), feeAddress = null, explorer = null } = {}) {
    const b = state(), p = plan();
    const meter = (kind, n) => ({ used: n, limit: p.limits[kind] });
    return {
      plan: { ...p }, since: b.since, month: b.month,
      plans: PLAN_ORDER.map((id) => ({ ...PLANS[id], current: id === b.plan })),
      usage: {
        customers: meter("customers", counts.customers ?? 0),
        invoicesPerMonth: meter("invoicesPerMonth", b.usage.invoices || 0),
        operatorPerMonth: meter("operatorPerMonth", b.usage.operator || 0),
        webhooks: meter("webhooks", counts.webhooks ?? 0),
      },
      accrued: Object.entries(b.accrued).filter(([, v]) => BigInt(v) > 0n).map(([token, v]) => {
        const t = byContract.get(token); return { token: t?.symbol ?? token, contract: token, units: v, amount: fmt(v, t) };
      }),
      lines: b.lines.slice(0, 12).map((l) => { const t = byContract.get(l.token); return { ...l, token: t?.symbol ?? l.token, amount: fmt(l.amount, t), fee: fmt(l.fee, t), explorer: l.txHash && explorer ? `${explorer}/tx/${l.txHash}` : null }; }),
      history: b.history.slice(0, 12).map((h) => { const t = h.token && byContract.get(h.token); return { ...h, token: t?.symbol ?? h.token, amount: h.amount != null ? fmt(h.amount, t) : null, explorer: h.txHash && explorer ? `${explorer}/tx/${h.txHash}` : null }; }),
      feeAddress,
    };
  }

  return { state, plan, onPayment, check, use, used, settled, activate, view };
}
