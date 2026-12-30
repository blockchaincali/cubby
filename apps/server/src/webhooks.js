// Signed webhook delivery. Each POST carries X-Cubby-Signature: sha256=<hex HMAC of the body>.
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";

export function sign(secret, body) {
  return "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
}

// Anyone can add an endpoint on the public demo, so webhooks must never reach the server's own network.
const blocked = new net.BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]]) blocked.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of [["::", 128], ["::1", 128], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]]) blocked.addSubnet(ip, bits, "ipv6");

/** True for loopback, private, link-local and reserved addresses. */
export function isPrivateAddress(ip) {
  const family = net.isIP(ip);
  return family === 0 || blocked.check(ip, family === 6 ? "ipv6" : "ipv4");
}

/** Throws unless the URL is http(s) and every address it resolves to is public.
 *  CUBBY_ALLOW_PRIVATE_WEBHOOKS=1 turns the address check off, for testing against localhost. */
export async function checkWebhookUrl(url, lookup = (host) => dns.lookup(host, { all: true })) {
  let u;
  try { u = new URL(url); } catch { throw new Error("Give an http(s) URL"); }
  if (!/^https?:$/.test(u.protocol)) throw new Error("Give an http(s) URL");
  if (process.env.CUBBY_ALLOW_PRIVATE_WEBHOOKS === "1") return;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const found = net.isIP(host) ? [{ address: host }] : await lookup(host).catch(() => []);
  if (!found.length) throw new Error("That webhook host can't be found.");
  if (found.some((a) => isPrivateAddress(a.address))) throw new Error("Webhooks can only go to a public address.");
}

export async function deliver(hooks, entry, json) {
  const body = json(entry);
  await Promise.all(hooks.map(async (h) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await checkWebhookUrl(h.url); // checked again on every send: DNS can change after the endpoint is added
        const r = await fetch(h.url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-cubby-signature": sign(h.secret, body), "x-cubby-event": entry.type },
          body,
          redirect: "manual", // a redirect could point back inside the network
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
