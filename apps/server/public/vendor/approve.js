// The approver device: keeps the vault's ML-DSA-65 key in this browser only, rebuilds each
// request's message from its details, signs it locally and sends back only the signature.
//
// The key can be locked with a passkey (Face ID, Touch ID, Windows Hello, a security key): the seed
// is encrypted with AES-GCM under a key derived from the passkey's PRF output, so a copied browser
// profile or a stolen laptop can't approve anything without the person's biometric or PIN.
import { outflowMessage, pqKeypair, pqSign, fingerprint, toHex, fromHex } from "./pqmsg.js";

const slot = (vault) => `cubby.pq.${vault}`;
const enc = new TextEncoder();
const b64 = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function read(vault) {
  try {
    const raw = localStorage.getItem(slot(vault));
    if (!raw) return null;
    if (raw.startsWith("{")) return { protected: true, ...JSON.parse(raw) };
    return { protected: false, seed: raw };
  } catch { return null; }
}

/** What this device holds, without unlocking anything: { present, protected, fingerprint }. */
export function keyStatus(vault) {
  const r = read(vault);
  if (!r) return { present: false };
  if (r.protected) return { present: true, protected: true, fingerprint: r.fp };
  try { return { present: true, protected: false, fingerprint: fingerprint(pqKeypair(fromHex(r.seed)).publicKey) }; }
  catch { return { present: false }; }
}

export function saveKey(vault, seedHex) {
  const s = String(seedHex).trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error("A post-quantum seed is 64 hex characters (32 bytes).");
  pqKeypair(fromHex(s));
  try { localStorage.setItem(slot(vault), s); } catch { throw new Error("This browser won't store the key (private mode?)."); }
  return keyStatus(vault);
}
export const forgetKey = (vault) => { try { localStorage.removeItem(slot(vault)); } catch {} };

// ---------- passkey lock (WebAuthn PRF → HKDF → AES-GCM)
export const passkeySupported = () => Boolean(window.PublicKeyCredential && navigator.credentials?.create && crypto?.subtle);

async function aesKey(prfOutput, salt) {
  const base = await crypto.subtle.importKey("raw", prfOutput, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode("cubby approver seed v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function prfFromPasskey(credId, prfSalt) {
  const a = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: "public-key", id: credId }],
      userVerification: "required",
      extensions: { prf: { eval: { first: prfSalt } } },
    },
  });
  const out = a?.getClientExtensionResults?.().prf?.results?.first;
  if (!out) throw new Error("This passkey can't unlock keys (no PRF support). Try another browser or device.");
  return new Uint8Array(out);
}

/** Lock the key on this device with a new passkey. */
export async function protectWithPasskey(vault) {
  const r = read(vault);
  if (!r || r.protected) throw new Error(r ? "The key is already locked with a passkey." : "Import the approver key first.");
  if (!passkeySupported()) throw new Error("This browser doesn't support passkeys.");
  const fp = keyStatus(vault).fingerprint;
  const prfSalt = crypto.getRandomValues(new Uint8Array(32));
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "Cubby approver" },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: `approver-${fp}`, displayName: `Cubby approver ${fp}` },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
      extensions: { prf: { eval: { first: prfSalt } } },
    },
  });
  const credId = new Uint8Array(cred.rawId);
  let out = cred.getClientExtensionResults?.().prf?.results?.first;
  // Some authenticators only return PRF output on get(), not create().
  out = out ? new Uint8Array(out) : await prfFromPasskey(credId, prfSalt);
  const hkdfSalt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(out, hkdfSalt);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, fromHex(r.seed));
  localStorage.setItem(slot(vault), JSON.stringify({ v: 1, fp, cred: b64(credId), prfSalt: b64(prfSalt), hkdfSalt: b64(hkdfSalt), iv: b64(iv), ct: b64(ct) }));
  return keyStatus(vault);
}

/** Get the secret key to sign with, asking for the passkey if the key is locked. */
export async function unlock(vault) {
  const r = read(vault);
  if (!r) throw new Error("This device doesn't hold the approver key.");
  let seed;
  if (r.protected) {
    const out = await prfFromPasskey(unb64(r.cred), unb64(r.prfSalt));
    const key = await aesKey(out, unb64(r.hkdfSalt));
    try { seed = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(r.iv) }, key, unb64(r.ct))); }
    catch { throw new Error("That passkey doesn't unlock this key."); }
  } else seed = fromHex(r.seed);
  const kp = pqKeypair(seed);
  return { fingerprint: fingerprint(kp.publicKey), secretKey: kp.secretKey };
}

/** Sign an approval request on this device and send the signature to the server. */
export async function approve(req, vault) {
  const st = keyStatus(vault);
  if (!st.present) throw new Error("This device doesn't hold the approver key.");
  if (req.fingerprint && st.fingerprint !== req.fingerprint) throw new Error("The key on this device isn't the vault's registered approver key.");
  const key = await unlock(vault);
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
