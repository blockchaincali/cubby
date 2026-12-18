// The approver device builds approval messages in the browser. They must match the SDK (and so the
// contract) byte for byte, or the vault rejects the signature.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, StrKey, MuxedAccount, Account } from "@stellar/stellar-sdk";
import { outflowMessage as sdkMessage, cubbyAddress, pqKeypair as sdkKeypair, pqVerify as sdkVerify } from "cubby-sdk";
import { outflowMessage, pqKeypair, pqSign, fingerprint, splitMuxed } from "../public/vendor/pqmsg.js";
import crypto from "node:crypto";

const vault = "CCXHRFGIATT7EQJQL6OYUBFDVYI3Q2UK6TC7HVL4GUR5K75Q3VVVSDI3";
const token = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";

test("browser message matches the SDK for every kind of destination", () => {
  const g = Keypair.random().publicKey();
  const m = new MuxedAccount(new Account(g, "0"), "987654321").accountId();
  const w = cubbyAddress(vault, 42);
  const cases = [
    { action: "refund", to: g, amount: 5500000000n, customerId: 1n, nonce: 0n },
    { action: "payout", to: m, amount: 1n, customerId: 18446744073709551615n, nonce: 7n },
    { action: "sweep", to: w, amount: 170141183460469231731687303715884105727n, nonce: 123456789n },
    { action: "refund", to: vault, amount: 999n, customerId: 3n, nonce: 2n },
  ];
  for (const c of cases) {
    const a = Buffer.from(outflowMessage({ vault, token, ...c }));
    const b = Buffer.from(sdkMessage({ vault, token, ...c }));
    assert.equal(a.toString("hex"), b.toString("hex"), `${c.action} to ${c.to.slice(0, 1)}`);
  }
  assert.equal(splitMuxed(w).address, vault);
  assert.equal(splitMuxed(w).id, 42n);
  assert.equal(splitMuxed(m).address, g);
});

test("a signature made in the browser verifies with the SDK", () => {
  const seed = crypto.randomBytes(32);
  const kp = pqKeypair(seed);
  assert.deepEqual(Buffer.from(kp.publicKey), Buffer.from(sdkKeypair(seed).publicKey));
  const msg = outflowMessage({ vault, token, action: "refund", to: Keypair.random().publicKey(), amount: 10n, customerId: 1n, nonce: 4n });
  assert.ok(sdkVerify(pqSign(msg, kp.secretKey), msg, kp.publicKey));
  assert.equal(fingerprint(kp.publicKey), crypto.createHash("sha256").update(kp.publicKey).digest("hex").slice(0, 16));
});
