// Starts the real server without keys, on its own port and an empty data folder, and checks its HTTP API.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js");
let child, base, dir;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cubby-api-"));
  fs.writeFileSync(path.join(dir, "cubby.db"), ""); // an empty database, so existing local books aren't copied in
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  base = `http://127.0.0.1:${port}`;
  const keyless = { CUBBY_ENV: "test", CUBBY_ADMIN_SECRET: "", CUBBY_APPROVER_SECRET: "", CUBBY_DEMO_PAYER_SECRET: "", ORBIO_API_KEY: "" };
  child = spawn(process.execPath, [entry], { env: { ...process.env, ...keyless, PORT: String(port), DATA_DIR: dir }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/api/status`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("the server didn't start");
});
after(() => { child?.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const post = async (url, body) => {
  const r = await fetch(base + url, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test("the per-key price endpoint exists from the first request", async () => {
  const r = await post("/api/agent/price", { apiKey: "rk_agent", price: "0.02" });
  assert.equal(r.status, 503); // a keyless copy has x402 off, but the route answers
  assert.match(r.body.error, /x402 is off/);
});

test("a customer gets a W-address and an invoice with a pay link", async () => {
  const c = await post("/api/customers", { label: "Test Co" });
  assert.equal(c.status, 201);
  assert.match(c.body.cubby, /^W/);
  const inv = await post("/api/invoices", { customerId: c.body.id, amount: "12.50", memo: "Test" });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.amount, "125000000");
  assert.match(inv.body.payUrl, new RegExp(`/pay/${inv.body.id}$`));
});

test("bad input is a clear 4xx, never a 500", async () => {
  assert.equal((await post("/api/invoices", { customerId: "1", amount: "0" })).status, 400);
  assert.equal((await post("/api/invoices", { customerId: "1", amount: "-5" })).status, 400);
  assert.equal((await post("/api/invoices", { customerId: "999", amount: "5" })).status, 404);
  assert.equal((await post("/api/invoices/inv_999/void", {})).status, 404);
  assert.equal((await post("/api/nope", {})).status, 404);
  const broken = await post("/api/customers", "{bad");
  assert.equal(broken.status, 400);
  assert.deepEqual(broken.body, { error: "The request body isn't valid JSON." });
});

test("a keyless copy can't move money", async () => {
  assert.equal((await post("/api/sweep", { amount: "1" })).status, 503);
});

test("webhooks can't point inside the server's network", async () => {
  for (const url of ["http://127.0.0.1:3000/x", "http://169.254.169.254/latest", "http://[::1]/", "ftp://example.com"]) assert.equal((await post("/api/webhooks", { url })).status, 400, url);
});
