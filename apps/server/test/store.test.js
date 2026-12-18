// State lives in SQLite: books, invoices, activity, webhooks and x402 payments survive a restart,
// a transaction can only pay one x402 call, and a new vault starts fresh books.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore } from "../src/store.js";

test("survives a restart and keeps vaults apart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cubby-"));
  const s = await openStore(dir, "CVAULTA");
  assert.equal(s.kind, "sqlite");
  const c = s.books.addCustomer("Northwind");
  s.books.addInvoice({ customerId: c.id, token: "CTOKEN", amount: 100n });
  s.activity.unshift({ id: "a1", at: new Date().toISOString(), type: "invoice.created", customerId: c.id, amount: 100n });
  s.webhooks.push({ id: "w1", url: "https://example.com/hook", secret: "s", createdAt: "2026-12-18" });
  s.lastPayer[`${c.id}|CTOKEN`] = "GPAYER";
  s.apiKeys.rk_test = c.id;
  s.cursor = "cursor-1";
  assert.equal(s.recordX402("tx1", "rk_test", 5n, "GPAYER"), true);
  assert.equal(s.recordX402("tx1", "rk_test", 5n, "GPAYER"), false, "one transaction pays one call");
  s.flush();

  const t = await openStore(dir, "CVAULTA");
  assert.equal(t.books.customers.size, 1);
  assert.equal([...t.books.invoices.values()][0].amount, 100n);
  assert.equal(t.activity.length, 1);
  assert.equal(t.webhooks[0].url, "https://example.com/hook");
  assert.equal(t.lastPayer[`${c.id}|CTOKEN`], "GPAYER");
  assert.equal(t.cursor, "cursor-1");
  assert.equal(t.apiKeys.rk_test, c.id);
  assert.equal(t.x402Payments("rk_test").length, 1);

  const u = await openStore(dir, "CVAULTB");
  assert.equal(u.books.customers.size, 0, "a new vault starts with empty books");
  assert.equal(u.webhooks.length, 1, "webhooks carry over");
});
