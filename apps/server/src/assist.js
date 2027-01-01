// The docs assistant: answers developer questions from Cubby's own docs page.
//
// It can't touch the books or move money. It only reads the docs (public/docs.html, split into
// sections at startup) and answers with a short reply, optional code, and the sections it used.
// When someone asks it to *do* something (bill a customer, refund), it suggests the instruction to
// hand to the dashboard's operator instead, where every action is checked and money still meets
// the vault's on-chain rules.
//
// Because it can't move money, it may run on mainnet too. A copy without ORBIO_API_KEY can point
// its pages at another copy that has one (the docs page falls back to the testnet copy).

import fs from "node:fs";

const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** Split the docs page into { id, title, text } sections. */
export function docsSections(htmlText) {
  const main = htmlText.slice(htmlText.indexOf("<main"), htmlText.indexOf("</main>"));
  const out = [];
  const re = /<section id="([^"]+)"[^>]*>([\s\S]*?)<\/section>/g;
  let m;
  while ((m = re.exec(main))) {
    const inner = m[2].replace(/<(script|style)[\s\S]*?<\/\1>/g, "");
    const title = decode((inner.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/) || [, m[1]])[1].replace(/<a class="anchor"[\s\S]*?<\/a>/g, "").replace(/<[^>]+>/g, "")).trim();
    const text = decode(inner.replace(/<\/(p|li|h\d|tr|pre|summary|div)>/g, "\n").replace(/<(td|th)[^>]*>/g, " | ").replace(/<[^>]+>/g, ""))
      .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
    out.push({ id: m[1], title, text });
  }
  return out;
}

export function createAssist({ docsPath, network, vault, origin, env = process.env }) {
  const key = env.ORBIO_API_KEY, base = (env.ORBIO_BASE_URL || "https://api.orbio.so/api/v1").replace(/\/$/, ""), model = env.ORBIO_MODEL || "anthropic/claude-haiku-5.5";
  const enabled = Boolean(key);
  let sections = [];
  try { sections = docsSections(fs.readFileSync(docsPath, "utf8")); } catch (e) { console.warn("[cubby] docs assistant: couldn't read the docs:", e.message); }
  const ids = new Set(sections.map((s) => s.id));

  const perIp = new Map(); let day = new Date().toDateString(), today = 0;
  const DAILY = Number(env.CUBBY_ASSIST_DAILY || 400), PER_MIN = 8;
  function allow(ip) {
    const d = new Date().toDateString(); if (d !== day) { day = d; today = 0; }
    if (today >= DAILY) return "The docs assistant has reached today's limit on this server. The docs themselves are all here on the page.";
    const now = Date.now(), hits = (perIp.get(ip) || []).filter((t) => now - t < 60_000);
    if (hits.length >= PER_MIN) return "Slow down a little: a few questions a minute.";
    hits.push(now); perIp.set(ip, hits); today++; return null;
  }

  const SYSTEM = `You are Cubby's docs assistant. You help developers and businesses use Cubby: stablecoin virtual accounts on Stellar (one vault contract, a W-address per customer, payments that reconcile themselves).

Answer ONLY from the documentation below. If the docs don't cover something, say so plainly and point to the closest section or to GitHub (https://github.com/blockchaincali/cubby). Never invent endpoints, fields, numbers or package names.

Reply with ONLY a JSON object, no prose around it:
{"reply":"<2-5 short plain sentences; wrap code names in backticks>","code":{"lang":"<bash|js|ts|python|json>","text":"<a short working example>"} or null,"sections":["<section id>", ...],"handoff":"<instruction for the dashboard operator>" or null}

Rules:
- Write in plain words a non-expert can follow. Be brief.
- Include "code" only when it genuinely helps (an API call, a webhook check, SDK usage). Keep it under 25 lines. Use ORIGIN for the server address in examples.
- "sections": 1 to 3 ids from the list, the ones your answer comes from.
- You can't act on anything yourself. If the person asks to DO something in Cubby (create a customer, bill or invoice someone, refund, sweep, see who owes money), explain briefly and set "handoff" to a clear one-line instruction for the dashboard's AI operator, e.g. "Bill Northwind 250 TUSD for January". Otherwise "handoff" is null.
- Never ask for or accept secret keys, seed phrases or passwords.`;

  // Models sometimes put raw line breaks inside JSON strings; escape them before parsing.
  function lenient(t) {
    try { return JSON.parse(t); } catch {}
    let out = "", inStr = false, esc = false;
    for (const ch of t) {
      if (inStr) {
        if (esc) { esc = false; out += ch; continue; }
        if (ch === "\\") { esc = true; out += ch; continue; }
        if (ch === '"') inStr = false;
        out += ch === "\n" ? "\\n" : ch === "\r" ? "" : ch === "\t" ? "\\t" : ch;
      } else { if (ch === '"') inStr = true; out += ch; }
    }
    return JSON.parse(out);
  }

  const knowledge = () => `Section ids: ${sections.map((s) => s.id).join(", ")}\n\n` + sections.map((s) => `### [${s.id}] ${s.title}\n${s.text}`).join("\n\n");

  function parse(text) {
    const s = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
    const m = s.match(/\{[\s\S]*\}/) || (s.startsWith("{") ? [s] : null);
    if (!m) return { reply: s.slice(0, 900), code: null, sections: [], handoff: null };
    try {
      const j = lenient(m[0]);
      const code = j.code && typeof j.code.text === "string" && j.code.text.trim() ? { lang: String(j.code.lang || "").slice(0, 12), text: j.code.text.slice(0, 2500) } : null;
      return {
        reply: String(j.reply || "").slice(0, 1200),
        code,
        sections: (Array.isArray(j.sections) ? j.sections : []).map(String).filter((id) => ids.has(id)).slice(0, 3),
        handoff: j.handoff ? String(j.handoff).slice(0, 200) : null,
      };
    } catch {
      // Cut off or malformed JSON: keep whatever reply text there is rather than showing raw JSON.
      const r = s.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)/);
      const reply = r ? r[1].replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\\(.)/g, "$1").trim() : "";
      const secs = [...s.matchAll(/"sections"\s*:\s*\[([^\]]*)\]/g)].flatMap((x) => [...x[1].matchAll(/"([\w-]+)"/g)].map((y) => y[1])).filter((id) => ids.has(id)).slice(0, 3);
      return { reply: reply ? (/[.!?]$/.test(reply) ? reply : reply + "…") : "I couldn't put that answer together. Could you ask it another way?", code: null, sections: secs, handoff: null };
    }
  }

  async function ask(message, history = [], page = {}) {
    const where = page.network === "mainnet" || network === "mainnet"
      ? "The person is on the MAINNET copy (real USDC, read-only: no refunds, sweeps, faucet, operator or cross-chain there). For anything hands-on, suggest the free testnet copy."
      : "The person is on the TESTNET copy (test money, every feature on).";
    const msgs = [{ role: "system", content: `${SYSTEM}\n\nNetwork: ${where} This server: ${page.origin || origin}. Vault: ${page.vault || vault}.\n\nDOCUMENTATION\n${knowledge()}` }];
    for (const h of history.slice(-6)) if (h && (h.role === "user" || h.role === "assistant")) msgs.push({ role: h.role, content: String(h.content).slice(0, 800) });
    msgs.push({ role: "user", content: String(message).slice(0, 600) });
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: msgs, max_tokens: 1400, temperature: 0.2 }),
      signal: AbortSignal.timeout(30_000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || j.error || `Inference failed (${r.status})`);
    const out = parse(j.choices?.[0]?.message?.content);
    if (out.code) out.code.text = out.code.text.replaceAll("ORIGIN", page.origin || origin);
    out.sections = out.sections.map((id) => ({ id, title: sections.find((s) => s.id === id)?.title || id }));
    return { ...out, model };
  }

  return { enabled, model, allow, ask, sections };
}
