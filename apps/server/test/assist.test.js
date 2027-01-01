// The docs assistant answers only from the docs page: sections are read from docs.html, the
// sections it cites must exist, and it can run on mainnet because it can't act on anything.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAssist, docsSections } from "../src/assist.js";

const docsPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "docs.html");

test("reads every docs section with its title and text", () => {
  const s = docsSections(fs.readFileSync(docsPath, "utf8"));
  const ids = s.map((x) => x.id);
  for (const id of ["quickstart", "api", "webhooks", "sdk", "approvals", "x402"]) assert.ok(ids.includes(id), id);
  const hooks = s.find((x) => x.id === "webhooks");
  assert.equal(hooks.title, "Webhooks");
  assert.match(hooks.text, /x-cubby-signature/);
  assert.doesNotMatch(hooks.text, /<span/);
});

function withModel(content, network = "testnet") {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (_url, init) => { seen.push(JSON.parse(init.body)); return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }); };
  const a = createAssist({ docsPath, network, vault: "CVAULT", origin: "https://cubby.example", env: { ORBIO_API_KEY: "k" } });
  return { a, seen, done: () => (globalThis.fetch = real) };
}

test("keeps only real sections, fills in the server address, passes a hand-off through", async () => {
  const { a, seen, done } = withModel(JSON.stringify({ reply: "Use `POST /api/invoices`.", code: { lang: "bash", text: "curl ORIGIN/api/invoices" }, sections: ["api", "made-up"], handoff: "Bill Acme 10 TUSD" }));
  try {
    const r = await a.ask("bill acme 10", [], {});
    assert.deepEqual(r.sections, [{ id: "api", title: "REST API" }]);
    assert.equal(r.code.text, "curl https://cubby.example/api/invoices");
    assert.equal(r.handoff, "Bill Acme 10 TUSD");
    assert.match(seen[0].messages[0].content, /\[webhooks\] Webhooks/);
  } finally { done(); }
});

test("runs on mainnet and tells the model the copy is read-only", async () => {
  const { a, seen, done } = withModel("not json at all", "mainnet");
  try {
    assert.equal(a.enabled, true);
    const r = await a.ask("how do refunds work?");
    assert.equal(r.reply, "not json at all");
    assert.match(seen[0].messages[0].content, /MAINNET copy/);
  } finally { done(); }
});

test("is off without a model key", () => {
  assert.equal(createAssist({ docsPath, network: "testnet", vault: "C", origin: "", env: {} }).enabled, false);
});
