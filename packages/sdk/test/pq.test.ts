import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { cubbyAddress, outflowMessage, pqKeypair, pqSign, pqVerify, splitMuxed, PQ_PUBLIC_KEY_BYTES, PQ_SIGNATURE_BYTES } from "../src/index.js";

const vault = "CC3A36UGEZCCMZILI2QFKPAV3NZ6QV36542MGOU5HRUXXCVTEXXJWFBQ";
const token = "CDLIHHXLB7ND5L6LBDXFNGL7KXEJRFRGS7EUUCSHPEBNQU3PLX4DZBXK";
const payer = "GBSLSAGFHHY6GMFZA6MXVGTGL7YAZB4WPF5ELNOFBQUIZV5NENLIP7DG";
const fixture = (f: string) => new Uint8Array(readFileSync(new URL(`../../../contracts/vault/src/fixtures/${f}`, import.meta.url)));

describe("post-quantum approval", () => {
  const k = pqKeypair(new Uint8Array(32).fill(7));

  it("derives ML-DSA-65 keys of the right size", () => {
    expect(k.publicKey.length).toBe(PQ_PUBLIC_KEY_BYTES);
  });

  it("builds the exact message bytes the vault contract builds", () => {
    const msg = outflowMessage({ vault, nonce: 3, action: "refund", token, to: payer, amount: 600n, customerId: 42n });
    expect(Buffer.from(msg).equals(Buffer.from(fixture("pq_msg.bin")))).toBe(true);
    expect(Buffer.from(k.publicKey).equals(Buffer.from(fixture("pq_pk.bin")))).toBe(true);
  });

  it("signs deterministically and verifies, and a changed amount fails", () => {
    const msg = outflowMessage({ vault, nonce: 0, action: "sweep", token, to: payer, amount: 10n });
    const sig = pqSign(msg, k.secretKey);
    expect(sig.length).toBe(PQ_SIGNATURE_BYTES);
    expect(Buffer.from(sig).equals(Buffer.from(pqSign(msg, k.secretKey)))).toBe(true);
    expect(pqVerify(sig, msg, k.publicKey)).toBe(true);
    const other = outflowMessage({ vault, nonce: 0, action: "sweep", token, to: payer, amount: 11n });
    expect(pqVerify(sig, other, k.publicKey)).toBe(false);
  });

  it("splits muxed destinations the way the contract sees them", () => {
    const w = cubbyAddress(vault, 9n);
    expect(splitMuxed(w)).toEqual({ address: vault, id: 9n });
    expect(splitMuxed(payer)).toEqual({ address: payer, id: null });
  });
});
