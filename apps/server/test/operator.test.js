// The AI operator only plans: whatever the model says, actions are checked against the real
// books before the dashboard runs them, and on a read-only copy (mainnet) no money can leave.
import test from "node:test";
import assert from "node:assert/strict";
import { Books } from "cubby-sdk";
import { createOperator } from "../src/operator.js";

const TOKENS = [{ symbol: "TUSD", contract: "CTUSD", decimals: 7 }];
const toUnits = (a, d) => { if (!/^\d+(\.\d+)?$/.test(a)) throw new Error("bad"); const [w, f = ""] = a.split("."); return BigInt(w) * 10n ** BigInt(d) + BigInt(f.padEnd(d, "0") || "0"); };
const fmt = (v, d) => (Number(v) / 10 ** d).toString();

function make(plan, network = "testnet", readOnly = false) {
  const books = new Books(); books.addCustomer("Northwind Studio"); books.addCustomer("Atlas Analytics");
  const op = createOperator({ books, tokens: TOKENS, network, vault: "CVAULT", vaultBalance: async () => 0n, tokenBy: (q) => TOKENS.find((t) => t.symbol === q), toUnits, fmt, readOnly, env: { ORBIO_API_KEY: "k", ORBIO_BASE_URL: "http://model" } });
  globalThis.fetch = async (_url, init) => ({ ok: true, json: async () => ({ choices: [{ message: { content: typeof plan === "function" ? plan(JSON.parse(init.body)) : plan } }] }) });
  return op;
}

test("on wherever there is a key, mainnet included", () => {
  assert.equal(make("{}", "mainnet", true).enabled, true);
  assert.equal(make("{}").enabled, true);
});

test("a read-only copy refuses refunds and sweeps but can still bill", async () => {
  let sys = "";
  const op = make((body) => { sys = body.messages[0].content; return JSON.stringify({ reply: "ok", actions: [
    { type: "refund", customer: "Northwind", amount: "1", token: "TUSD" },
    { type: "sweep", amount: "1", token: "TUSD" },
    { type: "create_invoice", customer: "Northwind", amount: "5", token: "TUSD" },
  ] }); }, "mainnet", true);
  const r = await op.ask("do things");
  assert.match(sys, /READ-ONLY/);
  assert.ok(r.actions[0].error && r.actions[1].error);
  assert.equal(r.actions[2].type, "create_invoice");
  assert.equal(r.actions[2].customerId, "1");
});

test("names become ids; unknown customers, tokens and amounts are refused", async () => {
  const op = make(JSON.stringify({ reply: "ok", actions: [
    { type: "create_invoice", customer: "northwind", amount: "250", token: "TUSD", memo: "Jan" },
    { type: "refund", customer: "Nobody", amount: "5", token: "TUSD" },
    { type: "sweep", amount: "lots", token: "TUSD" },
    { type: "create_invoice", customer: "Atlas", amount: "1", token: "DOGE" },
    { type: "transfer_everything", to: "G..." },
  ] }));
  const r = await op.ask("do things");
  assert.deepEqual(r.actions[0], { type: "create_invoice", token: "TUSD", amount: "250", customerId: "1", customer: "Northwind Studio", memo: "Jan" });
  assert.match(r.actions[1].error, /No customer/);
  assert.match(r.actions[2].error, /amount/);
  assert.match(r.actions[3].error, /Unknown token/);
  assert.equal(r.actions.length, 4); // the made-up action type is dropped
});

test("a new customer can be billed in the same instruction; the model sees the books", async () => {
  let seen = "";
  const op = make((body) => { seen = body.messages[0].content; return '```json\n{"reply":"Done","actions":[{"type":"create_customer","label":"Orbit Labs"},{"type":"create_invoice","customer":"Orbit Labs","amount":"120","token":"TUSD"}]}\n```'; });
  const r = await op.ask("Add Orbit Labs and bill them 120");
  assert.match(seen, /#1 Northwind Studio/);
  assert.deepEqual(r.actions.map((a) => a.type), ["create_customer", "create_invoice"]);
  assert.equal(r.actions[1].pendingCustomer, true);
});

test("spend guard limits calls per visitor", () => {
  const op = make("{}");
  for (let i = 0; i < 6; i++) assert.equal(op.allow("1.2.3.4"), null);
  assert.match(op.allow("1.2.3.4"), /Slow down/);
  assert.equal(op.allow("5.6.7.8"), null);
});
