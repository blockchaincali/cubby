// Builds the exact bytes the Cubby vault checks for a post-quantum approval, in the browser and
// with no dependencies, so the approver device signs what it shows, not what a server hands it.
// Mirrors outflowMessage() in packages/sdk/src/pq.ts (tested byte for byte in apps/server/test).
import { ml_dsa65, sha256 } from "./mldsa.js";

export const PQ_CONTEXT = new TextEncoder().encode("cubby-vault-v1");

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(s) {
  let bits = 0, val = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error(`Bad address character: ${ch}`);
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}
/** Decode a G, C, M or W strkey into its payload, checking the checksum. */
export function decodeStrKey(s) {
  const raw = base32(s);
  const body = raw.subarray(0, raw.length - 2);
  const sum = raw[raw.length - 2] | (raw[raw.length - 1] << 8);
  if (crc16(body) !== sum) throw new Error(`Bad checksum in ${s.slice(0, 6)}…`);
  return { version: s[0], payload: body.subarray(1) };
}

class W {
  constructor() { this.parts = []; }
  u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); this.parts.push(b); return this; }
  u64(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, BigInt(n))); this.parts.push(b); return this; }
  raw(b) { this.parts.push(b); return this; }
  opaque(b) { this.u32(b.length).raw(b); const pad = (4 - (b.length % 4)) % 4; if (pad) this.raw(new Uint8Array(pad)); return this; }
  bytes() { const n = this.parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n); let o = 0; for (const p of this.parts) { out.set(p, o); o += p.length; } return out; }
}
// ScVal arms used by the vault's message.
const sym = (w, s) => w.u32(15).opaque(new TextEncoder().encode(s));
const u64 = (w, n) => w.u32(5).u64(n);
const i128 = (w, n) => { const v = BigInt(n); w.u32(10).u64(BigInt.asIntN(64, v >> 64n)).u64(BigInt.asUintN(64, v)); };
const addr = (w, a) => {
  const { version, payload } = decodeStrKey(a);
  if (version === "G") w.u32(18).u32(0).u32(0).raw(payload);
  else if (version === "C") w.u32(18).u32(1).raw(payload);
  else throw new Error(`Expected a G or C address, got ${a.slice(0, 6)}…`);
};
/** Base address and muxed id of any destination, as the contract sees it. */
export function splitMuxed(to) {
  const { version, payload } = decodeStrKey(to);
  if (version === "G" || version === "C") return { address: to, id: null };
  const id = new DataView(payload.buffer, payload.byteOffset + 32, 8).getBigUint64(0);
  const base = payload.subarray(0, 32);
  return { address: encodeStrKey(version === "W" ? 2 << 3 : 6 << 3, base), id };
}
export function encodeStrKey(versionByte, payload) {
  const body = new Uint8Array(payload.length + 1);
  body[0] = versionByte; body.set(payload, 1);
  const sum = crc16(body), all = new Uint8Array(body.length + 2);
  all.set(body); all[body.length] = sum & 255; all[body.length + 1] = sum >> 8;
  let bits = 0, val = 0, out = "";
  for (const b of all) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

/** The bytes the vault signs over for a refund, payout or sweep. */
export function outflowMessage({ vault, nonce, action, token, to, amount, customerId = 0 }) {
  const dest = splitMuxed(to);
  const w = new W().u32(16).u32(1).u32(9); // ScVal::Vec(Some(9 items))
  sym(w, "cubby_pq"); addr(w, vault); u64(w, nonce); sym(w, action); addr(w, token);
  addr(w, dest.address);
  if (dest.id === null) w.u32(1); else u64(w, dest.id);
  i128(w, amount); u64(w, customerId);
  return w.bytes();
}

export const pqKeypair = (seed) => ml_dsa65.keygen(seed);
export const pqSign = (msg, secretKey) => ml_dsa65.sign(msg, secretKey, { context: PQ_CONTEXT, extraEntropy: false });
export const pqVerify = (sig, msg, publicKey) => ml_dsa65.verify(sig, msg, publicKey, { context: PQ_CONTEXT });
/** Same short fingerprint the server shows: first 16 hex chars of sha256(public key). */
export const fingerprint = (publicKey) => [...sha256(publicKey).subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const toHex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
