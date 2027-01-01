// "Ask Cubby": the docs assistant widget. Answers from the docs, shows working code, links the
// sections it used, and hands anything hands-on to the dashboard's operator.
//   <script src="/assist.js" data-fab></script>     floating button (docs page)
//   <script src="/assist.js"></script>              no button; open with CubbyAssist.open("question")
(() => {
  const me = document.currentScript;
  const css = `
.as-fab{position:fixed;right:22px;bottom:22px;z-index:80;height:52px;padding:0 18px 0 14px;border-radius:999px;border:1px solid var(--line2,rgba(255,255,255,.16));background:#F4F4F2;color:#0A0A0A;display:flex;align-items:center;gap:9px;font:500 14.5px var(--display,system-ui);cursor:pointer;box-shadow:0 14px 40px -12px rgba(0,0,0,.8),0 0 0 6px rgba(255,255,255,.05);transition:transform .3s cubic-bezier(.2,.7,.1,1)}
.as-fab:hover{transform:translateY(-2px)}
.as-fab svg{width:22px;height:22px}
.as-fab i{width:8px;height:8px;border-radius:50%;background:#3DDC97;animation:asp 2.4s infinite}
.as-fab.open{opacity:0;pointer-events:none}
@keyframes asp{0%{box-shadow:0 0 0 0 rgba(61,220,151,.55)}70%{box-shadow:0 0 0 8px rgba(61,220,151,0)}100%{box-shadow:0 0 0 0 rgba(61,220,151,0)}}
.as-panel{--a-bg:#0B0B0B;--a-ink:#EDEDEA;--a-mute:#9A9A96;--a-dim:#6A6A66;--a-line:rgba(255,255,255,.09);--a-line2:rgba(255,255,255,.16);--a-bub:#151515;--a-code:#080808;--a-in:#080808;--a-chip:#D6D6D2;--a-hov:rgba(255,255,255,.05);--a-acc:#F4F4F2;--a-acc-ink:#0A0A0A;--a-mint:#3DDC97;color:var(--a-ink);font-family:var(--display,system-ui);position:fixed;right:22px;bottom:22px;z-index:81;width:min(440px,calc(100vw - 28px));height:min(680px,calc(100vh - 110px));display:flex;flex-direction:column;background:var(--a-bg);border:1px solid var(--a-line2);border-radius:22px;box-shadow:0 30px 80px -20px rgba(0,0,0,.9);overflow:hidden;opacity:0;transform:translateY(14px) scale(.98);transform-origin:bottom right;pointer-events:none;transition:opacity .3s,transform .3s cubic-bezier(.2,.7,.1,1)}
.as-panel.on{opacity:1;transform:none;pointer-events:auto}
.as-hd{display:flex;align-items:center;gap:12px;padding:15px 16px 13px;border-bottom:1px solid var(--a-line)}
.as-av{width:36px;height:36px;border-radius:11px;background:var(--a-acc);color:var(--a-acc-ink);display:grid;place-items:center;flex:none}
.as-av svg{width:20px;height:20px}
.as-hd b{display:block;font-weight:500;font-size:15px}
.as-hd small{color:var(--a-mute);font-size:12.5px;display:flex;align-items:center;gap:6px}
.as-hd small::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--a-mint)}
.as-x{margin-left:auto;background:transparent;border:0;color:var(--a-mute);font-size:20px;cursor:pointer;width:34px;height:34px;border-radius:9px}
.as-x:hover{background:var(--a-hov);color:var(--a-ink)}
.as-body{flex:1 1 auto;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px;scroll-behavior:smooth}
.as-m{max-width:92%;padding:11px 14px;border-radius:16px;font-size:14.5px;line-height:1.55;animation:asin .35s cubic-bezier(.2,.7,.1,1);overflow-wrap:anywhere}
.as-m.bot{background:var(--a-bub);border:1px solid var(--a-line);border-bottom-left-radius:6px}
.as-m.me{align-self:flex-end;background:var(--a-acc);color:var(--a-acc-ink);border-bottom-right-radius:6px}
.as-m code{font-family:var(--mono,ui-monospace,monospace);font-size:.86em;background:var(--a-hov);border:1px solid var(--a-line);padding:0 5px;border-radius:5px}
.as-m.think{color:var(--a-mute)}
.as-m.think i{display:inline-block;width:5px;height:5px;margin-left:3px;border-radius:50%;background:var(--a-mute);animation:asd 1.2s infinite}
.as-m.think i:nth-child(2){animation-delay:.15s}.as-m.think i:nth-child(3){animation-delay:.3s}
@keyframes asd{0%,80%,100%{opacity:.25}40%{opacity:1}}
@keyframes asin{from{opacity:0;transform:translateY(6px)}}
.as-code{margin-top:10px;border:1px solid var(--a-line);border-radius:12px;background:var(--a-code);overflow:hidden;animation:asin .35s}
.as-code .bar{display:flex;align-items:center;justify-content:space-between;padding:5px 6px 5px 11px;border-bottom:1px solid var(--a-line);font:12px var(--mono,ui-monospace,monospace);color:var(--a-mute)}
.as-code button{font:inherit;background:none;border:1px solid var(--a-line);color:var(--a-mute);border-radius:7px;padding:3px 9px;cursor:pointer}
.as-code button:hover{color:var(--a-ink);border-color:var(--a-line2)}
.as-code pre{margin:0;padding:11px 12px;overflow:auto;font:12.5px/1.6 var(--mono,ui-monospace,monospace);color:var(--a-chip);max-height:260px}
.as-src{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.as-src a{font-size:12.5px;color:var(--a-ink);text-decoration:none;border:1px solid var(--a-line2);border-radius:999px;padding:4px 10px;display:inline-flex;gap:6px;align-items:center}
.as-src a::before{content:"§";color:var(--a-mint)}
.as-src a:hover{background:var(--a-hov)}
.as-hand{margin-top:10px;display:flex;align-items:center;gap:10px;border:1px solid var(--a-line2);border-radius:12px;padding:10px 12px;background:var(--a-hov)}
.as-hand span{flex:1;font-size:13px;color:var(--a-chip)}
.as-hand a{white-space:nowrap;font-size:13px;font-weight:500;background:var(--a-acc);color:var(--a-acc-ink);text-decoration:none;padding:7px 11px;border-radius:9px}
.as-chips{display:flex;flex-wrap:wrap;gap:7px;padding:2px 0 4px}.as-chips:empty{display:none}
.as-chips button{font:inherit;font-size:13px;line-height:1.35;text-align:left;color:var(--a-chip);background:transparent;border:1px solid var(--a-line2);border-radius:999px;padding:7px 12px;cursor:pointer;transition:all .2s}
.as-chips button:hover{background:var(--a-hov);border-color:var(--a-mute);color:var(--a-ink)}
.as-form{display:flex;gap:8px;padding:12px;border-top:1px solid var(--a-line)}
.as-form input{flex:1;min-width:0;font:inherit;font-size:15px;color:var(--a-ink);background:var(--a-in);border:1px solid var(--a-line2);border-radius:12px;padding:11px 13px;outline:none}
.as-form input::placeholder{color:var(--a-dim)}.as-form input:focus{border-color:var(--a-mute)}
.as-form button{width:44px;border-radius:12px;border:0;background:var(--a-acc);color:var(--a-acc-ink);font-size:18px;cursor:pointer}
.as-form button:disabled{opacity:.4;cursor:default}
.as-note{padding:0 16px 12px;font-size:11.5px;color:var(--a-dim)}
[data-theme="light"] .as-panel{--a-bg:#FFFFFF;--a-ink:#111110;--a-mute:#6B6B67;--a-dim:#8F8F8A;--a-line:rgba(0,0,0,.08);--a-line2:rgba(0,0,0,.14);--a-bub:#F3F3F0;--a-code:#FAFAF8;--a-in:#FAFAF8;--a-chip:#2A2A28;--a-hov:rgba(0,0,0,.04);--a-acc:#111110;--a-acc-ink:#FFFFFF;--a-mint:#0C9A60;box-shadow:0 30px 80px -24px rgba(0,0,0,.28)}
[data-theme="light"] .as-fab{background:#111110;color:#fff;border-color:transparent;box-shadow:0 14px 40px -12px rgba(0,0,0,.35),0 0 0 6px rgba(0,0,0,.04)}
.as-panel button,button.as-fab{min-height:0;white-space:normal;transform:none}
button.as-fab:hover:not(:disabled){background:#F4F4F2;border-color:var(--line2,rgba(255,255,255,.16));transform:translateY(-2px)}
[data-theme="light"] button.as-fab:hover:not(:disabled){background:#111110;border-color:transparent}
.as-panel button.as-x:hover:not(:disabled){background:var(--a-hov);border-color:transparent}
.as-panel .as-x{border:0;padding:0;min-height:0}
.as-panel .as-form button:hover:not(:disabled){background:var(--a-acc);border-color:transparent;opacity:.88}
.as-panel .as-form button{padding:0;border:0}
.as-panel .as-code button{padding:3px 9px;min-height:0;border-radius:7px}
.as-panel .as-code button:hover:not(:disabled){background:transparent;border-color:var(--a-line2)}
.as-panel .as-chips button{white-space:normal}
.as-panel .as-chips button:hover:not(:disabled){background:var(--a-hov);border-color:var(--a-mute)}
@media (max-width:520px){.as-panel{right:10px;left:10px;bottom:10px;width:auto;height:calc(100dvh - 86px)}.as-fab{right:16px;bottom:16px}}`;
  const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);

  const logo = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2" fill="currentColor"/></svg>`;
  const wrap = document.createElement("div");
  wrap.innerHTML = `${me?.hasAttribute("data-fab") ? `<button class="as-fab" id="asFab" type="button" aria-label="Ask Cubby about the docs" aria-expanded="false">${logo}Ask Cubby<i></i></button>` : ""}
<div class="as-panel" id="asPanel" role="dialog" aria-label="Ask Cubby" aria-hidden="true">
  <div class="as-hd"><div class="as-av">${logo}</div><div><b>Ask Cubby</b><small id="asSub">Docs assistant</small></div><button class="as-x" id="asX" type="button" aria-label="Close">×</button></div>
  <div class="as-body" id="asBody" aria-live="polite"></div>
  <form class="as-form" id="asForm"><input id="asIn" autocomplete="off" placeholder="Ask how to do anything with Cubby" aria-label="Ask a question"><button id="asGo" aria-label="Send">→</button></form>
  <div class="as-note">Answers come from Cubby's docs. It can't move money; hands-on requests open the dashboard's operator.</div>
</div>`;
  document.body.append(...wrap.children);

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
  const fmt = (t) => esc(t).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  const body = $("asBody");
  let cfg = null, hist = [], started = false, busy = false, chipsEl = null;
  const onDocs = location.pathname.replace(/\/$/, "") === "/docs";

  const CHIPS = [
    "Take my first test payment",
    "How do I give each customer an address?",
    "Verify a webhook signature in Node",
    "What happens above the approval threshold?",
    "Charge AI agents per API call",
    "Bill Northwind 250 TUSD for January",
  ];
  const msg = (cls, html) => { const d = document.createElement("div"); d.className = "as-m " + cls; d.innerHTML = html; body.appendChild(d); body.scrollTop = body.scrollHeight; return d; };
  const type = (el, html) => new Promise((done) => {
    const tmp = document.createElement("div"); tmp.innerHTML = html;
    const parts = [...tmp.childNodes].map((n) => [n.textContent, n.nodeName === "#text" ? null : n.nodeName.toLowerCase()]);
    const total = parts.reduce((a, [t]) => a + t.length, 0); let shown = 0; const step = Math.max(1, Math.round(total / 80));
    const tick = () => {
      shown = Math.min(total, shown + step); let left = shown;
      el.innerHTML = parts.map(([t, tag]) => { const s = esc(t.slice(0, Math.max(0, left))); left -= t.length; return tag ? `<${tag}>${s}</${tag}>` : s; }).join("");
      body.scrollTop = body.scrollHeight; shown < total ? setTimeout(tick, 14) : done();
    };
    tick();
  });
  function chips(list) {
    chipsEl?.remove(); chipsEl = null;
    if (!list?.length) return;
    chipsEl = document.createElement("div"); chipsEl.className = "as-chips";
    chipsEl.innerHTML = list.map((c) => `<button type="button">${esc(c)}</button>`).join("");
    chipsEl.querySelectorAll("button").forEach((b) => (b.onclick = () => ask(b.textContent)));
    body.appendChild(chipsEl); body.scrollTop = body.scrollHeight;
  }
  const handoffUrl = (text) => {
    const base = cfg?.network === "mainnet" ? (cfg.links?.testnet || "") : "";
    return `${base}/?agent=1&q=${encodeURIComponent(text)}`;
  };
  const docsHref = (id) => (onDocs ? `#${id}` : `/docs#${id}`);

  async function ask(text) {
    text = String(text || "").trim();
    if (busy || !text) return;
    busy = true; chips(null); $("asIn").value = ""; $("asGo").disabled = true;
    msg("me", esc(text));
    const t = msg("bot think", "Looking through the docs<i></i><i></i><i></i>");
    try {
      const url = (cfg?.assist?.url || "") + "/api/assist";
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: text, history: hist, page: { network: cfg?.network, origin: location.origin, vault: cfg?.vault } }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "The assistant couldn't answer just now.");
      hist.push({ role: "user", content: text }, { role: "assistant", content: j.reply || "" });
      t.className = "as-m bot";
      await type(t, fmt(j.reply || "Here you go."));
      if (j.code?.text) {
        const c = document.createElement("div"); c.className = "as-code";
        c.innerHTML = `<div class="bar"><span>${esc(j.code.lang || "code")}</span><button type="button">Copy</button></div><pre>${esc(j.code.text)}</pre>`;
        const b = c.querySelector("button"); b.onclick = () => { navigator.clipboard?.writeText(j.code.text); b.textContent = "Copied"; setTimeout(() => (b.textContent = "Copy"), 1400); };
        t.appendChild(c);
      }
      if (j.sections?.length) t.insertAdjacentHTML("beforeend", `<div class="as-src">${j.sections.map((s) => `<a href="${docsHref(esc(s.id))}" data-sec="${esc(s.id)}">${esc(s.title)}</a>`).join("")}</div>`);
      if (j.handoff) t.insertAdjacentHTML("beforeend", `<div class="as-hand"><span>${cfg?.network === "mainnet" ? "Try it with test money: " : ""}“${esc(j.handoff)}”</span><a href="${esc(handoffUrl(j.handoff))}">${cfg?.network === "mainnet" ? "Do it on testnet" : "Do it now"} →</a></div>`);
      t.querySelectorAll("[data-sec]").forEach((a) => (a.onclick = () => { if (onDocs && innerWidth < 860) close(); }));
      body.scrollTop = body.scrollHeight;
      chips(followUps(text, j));
    } catch (e) { t.className = "as-m bot"; t.textContent = e.message; chips(CHIPS.slice(0, 3)); }
    busy = false; $("asGo").disabled = false; if (innerWidth > 860) $("asIn").focus();
  }
  // Suggestions that follow on from what was just asked.
  function followUps(q, j) {
    const s = (q + " " + (j.sections || []).map((x) => x.id).join(" ")).toLowerCase();
    const pick = [];
    if (/webhook/.test(s)) pick.push("Which events can I receive?", "How are failed deliveries retried?");
    if (/approv|threshold|quantum|pq/.test(s)) pick.push("How do I sign an approval with the SDK?", "What if someone steals the server key?");
    if (/x402|agent|api call/.test(s)) pick.push("How do I set a price per API key?");
    if (/address|w-address|customer/.test(s)) pick.push("What if someone pays the plain vault address?");
    if (/invoice|pay|checkout|quickstart/.test(s)) pick.push("What happens if a customer underpays?", "Build my own checkout page");
    if (/base|cctp|cross/.test(s)) pick.push("Which chains can pay in?");
    if (/self|host|install|run/.test(s)) pick.push("Which environment variables do I need?");
    const rest = CHIPS.filter((c) => c.toLowerCase() !== q.toLowerCase());
    return [...new Set([...pick, ...rest])].slice(0, 3);
  }

  async function open(q) {
    $("asPanel").classList.add("on"); $("asPanel").setAttribute("aria-hidden", "false"); $("asFab")?.classList.add("open"); $("asFab")?.setAttribute("aria-expanded", "true");
    if (!started) {
      started = true;
      cfg = cfg || (await fetch("/api/config").then((r) => r.json()).catch(() => ({})));
      $("asSub").textContent = cfg.network === "mainnet" ? "Docs assistant · mainnet" : "Docs assistant · testnet";
      if (!cfg.assist) {
        $("asForm").hidden = true;
        msg("bot", "The assistant isn't switched on for this copy. Everything it knows is on the <a href=\"/docs\" style=\"color:inherit\">docs page</a>.");
        return;
      }
      const t = msg("bot", "");
      await type(t, fmt(cfg.network === "mainnet"
        ? "Hi, I'm Cubby's docs assistant. Ask how anything works and I'll answer with working code. You're on mainnet, which is read-only, so anything hands-on opens the free testnet copy."
        : "Hi, I'm Cubby's docs assistant. Ask how to do anything with Cubby and I'll answer with working code and the docs section it comes from. Ask me to do something, and I'll hand it to the dashboard's operator."));
      if (!q) chips(CHIPS);
    }
    if (q) ask(q); else if (innerWidth > 860) $("asIn").focus();
  }
  function close() { $("asPanel").classList.remove("on"); $("asPanel").setAttribute("aria-hidden", "true"); $("asFab")?.classList.remove("open"); $("asFab")?.setAttribute("aria-expanded", "false"); }
  $("asFab") && ($("asFab").onclick = () => open());
  $("asX").onclick = close;
  addEventListener("keydown", (e) => e.key === "Escape" && $("asPanel").classList.contains("on") && close());
  $("asForm").onsubmit = (e) => { e.preventDefault(); ask($("asIn").value); };
  const p = new URLSearchParams(location.search);
  if (p.has("ask")) setTimeout(() => open(p.get("ask") || ""), 500);
  window.CubbyAssist = { open, close };
})();
