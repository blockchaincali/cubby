// The approver device: keeps the vault's ML-DSA-65 key in this browser only, rebuilds each
// request's message from its details, signs it locally and sends back just the signature.
import { outflowMessage, pqKeypair, pqSign, fingerprint, toHex, fromHex } from "./pqmsg.js";

const slot = (vault) => `cubby.pq.${vault}`;
export function loadKey(vault) {
  try {
    const seed = localStorage.getItem(slot(vault));
    if (!seed) return null;
    const kp = pqKeypair(fromHex(seed));
    return { seed, fingerprint: fingerprint(kp.publicKey), secretKey: kp.secretKey };
  } catch { return null; }
}
export function saveKey(vault, seedHex) {
  const s = String(seedHex).trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error("A post-quantum seed is 64 hex characters (32 bytes).");
  const kp = pqKeypair(fromHex(s));
  try { localStorage.setItem(slot(vault), s); } catch { throw new Error("This browser won't store the key (private mode?)."); }
  return { seed: s, fingerprint: fingerprint(kp.publicKey), secretKey: kp.secretKey };
}
export const forgetKey = (vault) => { try { localStorage.removeItem(slot(vault)); } catch {} };

/** Sign an approval request with the key on this device and send the signature to the server. */
export async function approve(req, key) {
  if (!key) throw new Error("This device doesn't hold the approver key.");
  if (req.fingerprint && key.fingerprint !== req.fingerprint) throw new Error("The key on this device isn't the vault's registered approver key.");
  const msg = outflowMessage({ vault: req.vault, nonce: BigInt(req.nonce), action: req.action, token: req.token, to: req.to, amount: BigInt(req.amount), customerId: BigInt(req.customerId || 0) });
  const signature = toHex(pqSign(msg, key.secretKey));
  const r = await fetch(`/api/approvals/${req.id}/sign`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
export async function reject(req) {
  const r = await fetch(`/api/approvals/${req.id}/reject`, { method: "POST" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
