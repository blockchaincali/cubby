import test from "node:test";
import assert from "node:assert/strict";
import { createBilling, feeFor, PLANS, LimitError } from "../src/billing.js";

const TUSD = { symbol: "TUSD", contract: "CTUSD", decimals: 7 };
const XLM = { symbol: "XLM", contract: "CXLM", decimals: 7 };
const u = (n) => BigInt(Math.round(n * 1e7));
const fresh = () => { const store = { save() {} }; return { store, b: createBilling({ store, tokens: [TUSD, XLM] }) }; };

test("fee is basis points of the payment, capped per payment", () => {
  assert.equal(feeFor("starter", u(100)), u(0.5));        // 0.5% of 100
  assert.equal(feeFor("starter", u(5000)), u(5));         // 25 capped at 5
  assert.equal(feeFor("growth", u(100)), u(0.2));
  assert.equal(feeFor("scale", u(100000)), u(1));
  assert.equal(feeFor("starter", 0n), 0n);
});

test("payments accrue fees once per payment, never on XLM", () => {
  const { b } = fresh();
  assert.equal(b.onPayment({ token: "CTUSD", amount: u(200), txHash: "t1", customerId: "1" }), u(1));
  assert.equal(b.onPayment({ token: "CTUSD", amount: u(200), txHash: "t1", customerId: "1" }), 0n); // replayed
  assert.equal(b.onPayment({ token: "CXLM", amount: u(200), txHash: "t2", customerId: "1" }), 0n);
  assert.equal(b.state().accrued.CTUSD, String(u(1)));
  b.settled("CTUSD", u(1), "h");
  assert.equal(b.state().accrued.CTUSD, "0");
  assert.equal(b.state().history[0].kind, "fees");
});

test("limits answer 402 with the plan to upgrade to", () => {
  const { b } = fresh();
  b.check("customers", 24);
  assert.throws(() => b.check("customers", 25), (e) => e instanceof LimitError && e.status === 402 && e.extra.upgrade === "growth");
  b.activate("growth", { token: "CTUSD", amount: u(49), hash: "h2" });
  b.check("customers", 25);
  b.check("invoicesPerMonth", 1e9); // unlimited on Growth
  assert.equal(b.state().history[0].plan, "growth");
});

test("usage resets each month", () => {
  let now = new Date("2026-12-30T00:00:00Z");
  const store = { save() {} };
  const b = createBilling({ store, tokens: [TUSD], now: () => now });
  b.use("invoices"); b.use("invoices");
  assert.equal(b.used("invoices"), 2);
  now = new Date("2027-01-02T00:00:00Z");
  assert.equal(b.used("invoices"), 0);
});

test("view formats meters and plans", () => {
  const { b } = fresh();
  b.onPayment({ token: "CTUSD", amount: u(100), txHash: "t", customerId: "2", customerLabel: "Atlas" });
  const v = b.view({ counts: { customers: 6, webhooks: 0 }, fmt: (x) => (Number(x) / 1e7).toString() });
  assert.equal(v.plan.id, "starter");
  assert.deepEqual(v.usage.customers, { used: 6, limit: PLANS.starter.limits.customers });
  assert.equal(v.accrued[0].amount, "0.5");
  assert.equal(v.plans.find((p) => p.current).id, "starter");
});
