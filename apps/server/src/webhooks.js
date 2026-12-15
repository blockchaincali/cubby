// Signed webhook delivery. Each POST carries X-Cubby-Signature: sha256=<hex HMAC of the body>.
import crypto from "node:crypto";

export function sign(secret, body) {
  return "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
}

export async function deliver(hooks, entry, json) {
  const body = json(entry);
  await Promise.all(hooks.map(async (h) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await fetch(h.url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-cubby-signature": sign(h.secret, body), "x-cubby-event": entry.type },
          body,
          signal: AbortSignal.timeout(5000),
        });
        h.lastStatus = r.status;
        if (r.ok) return;
      } catch (e) {
        h.lastStatus = String(e.message || e);
      }
      await new Promise((res) => setTimeout(res, 500 * attempt));
    }
  }));
}
