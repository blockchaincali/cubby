// Vault Lab control flow against a fake Stellar RPC: the honest twin must pass, the attack is judged
// with signatures enforced, then sent and recorded. The real refusals come from the live vault.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Account, Keypair, Networks, SorobanDataBuilder, nativeToScVal, scValToNative } from "@stellar/stellar-sdk";
import { pqKeypair } from "cubby-sdk";
import { createLab, explain, ATTACKS } from "../src/lab.js";

const vault = "CD72R6LXMMRAXBKRVGQZSWYMNHBTNSDSOWYMNSH7IQSZZTXVYVBVELZZ";
const token = "CDLIHHXLB7ND5L6LBDXFNGL7KXEJRFRGS7EUUCSHPEBNQU3PLX4DZBXK";
const seed = "24639ee4a97d31daa1041358641506a3bb0037d648fe66469ecaf0f0f539ecd1";
const keyHex = Buffer.from(pqKeypair(Buffer.from(seed, "hex")).publicKey).toString("hex");

function fakeServer({ attackError = "HostError: Error(Contract, #4)", landed = "FAILED", balance = 10_000_000_000n } = {}) {
  const calls = { sent: [], enforce: 0 };
  const fnOf = (tx) => tx.operations[0].func.invokeContract.functionName.toString();
  const argsOf = (tx) => tx.operations[0].func.invokeContract.args;
  return {
    calls,
    getAccount: async (a) => new Account(a, "100"),
    getLatestLedger: async () => ({ sequence: 1000 }),
    simulateTransaction: async (tx, _r, mode) => {
      const fn = String(fnOf(tx));
      if (fn === "policy") return { result: { retval: nativeToScVal({ approval_threshold: 50000000n, daily_limit: 5000000000n }) } };
      if (fn === "pq_nonce") return { result: { retval: nativeToScVal(3n, { type: "u64" }) } };
      if (fn === "balance") return { result: { retval: nativeToScVal(balance, { type: "i128" }) } };
      const ok = { result: { auth: [], retval: nativeToScVal(null) }, transactionData: new SorobanDataBuilder().setResources(3_000_000, 2000, 500), minResourceFee: "90000" };
      if (mode !== "enforce") return ok;
      calls.enforce++;
      return calls.enforce === 1 ? ok : { error: attackError };
    },
    sendTransaction: async (tx) => { calls.sent.push(tx); return { status: "PENDING", hash: "ab".repeat(32) }; },
    pollTransaction: async () => ({ status: landed, ledger: 2_506_198 }),
    argsOf,
  };
}

function makeLab(server, extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-"));
  return createLab({
    server, passphrase: Networks.TESTNET, vault, tokens: [token], admin: Keypair.random(), outsider: Keypair.random(),
    demoSeed: seed, onChainKeyHex: keyHex, dataDir, txUrl: (h) => `https://stellar.expert/explorer/testnet/tx/${h}`, ...extra,
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("refuses to run when the demo key doesn't match the vault", () => {
  const lab = makeLab(fakeServer(), { onChainKeyHex: "00" });
  assert.equal(lab.available, false);
  assert.match(lab.view().unavailable, /doesn't match/);
});

test("an attack is judged, sent and recorded as refused in a ledger", async () => {
  const s = fakeServer();
  const lab = makeLab(s);
  const r = await lab.run("no-pq");
  assert.equal(r.verdict, "refused");
  assert.equal(r.expected, true);
  assert.equal(r.ledger, 2_506_198);
  assert.match(r.reason, /PqSignatureRequired/);
  assert.equal(s.calls.sent.length, 1);
  // The attack really is the unsigned version: its last argument is void.
  const args = s.argsOf(s.calls.sent[0]);
  assert.equal(scValToNative(args[4]), null);
  assert.equal(scValToNative(args[3]), 50000001n); // just above the threshold
  const v = lab.view();
  assert.equal(v.totals.onChain, 1);
  assert.equal(v.totals.accepted, 0);
});

test("the control is only simulated, never sent", async () => {
  const s = fakeServer();
  const lab = makeLab(s);
  const r = await lab.run("control");
  assert.equal(r.verdict, "accepted");
  assert.equal(s.calls.sent.length, 0);
});

test("a negative amount attack sends minus one unit", async () => {
  const s = fakeServer({ attackError: "HostError: Error(Contract, #1)" });
  const lab = makeLab(s);
  const r = await lab.run("negative");
  assert.equal(scValToNative(s.argsOf(s.calls.sent[0])[3]), -1n);
  assert.equal(r.expected, true);
});

test("an attack that lands is reported as ACCEPTED, not hidden", async () => {
  const s = fakeServer({ landed: "SUCCESS" });
  const lab = makeLab(s);
  const r = await lab.run("tamper-amount");
  assert.equal(r.verdict, "ACCEPTED");
  assert.equal(lab.view().totals.accepted, 1);
});

test("runs are spaced out so the lab can't be spammed", async () => {
  const lab = makeLab(fakeServer());
  await lab.run("control");
  await assert.rejects(lab.run("no-pq"), /Try again/);
  await sleep(10);
});

test("explains what to top up when the vault can't cover the honest refund", async () => {
  const lab = makeLab(fakeServer({ balance: 1000n }));
  await assert.rejects(lab.run("no-pq"), /needs a little more test money/);
});

test("every attack names the contract test that covers it", () => {
  const tests = fs.readFileSync(new URL("../../../contracts/vault/src/test.rs", import.meta.url), "utf8");
  for (const a of ATTACKS) assert.ok(tests.includes(`fn ${a.test}(`), `missing test ${a.test}`);
  assert.match(explain("Error(Crypto, InvalidInput)"), /ML-DSA-65/);
});
