// Shared header and footer for Cubby's public pages. Include it as the first thing in <body>:
//   <script src="/site.js" data-page="pricing"></script>        (add data-overlay on pages whose hero sits under the header)
(() => {
  const me = document.currentScript, page = me?.dataset.page || "", overlay = me?.hasAttribute("data-overlay");
  const logo = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2" fill="currentColor"/></svg>';
  const cur = (p) => (p === page ? ' aria-current="page"' : "");
  const home = page === "home" ? "" : "/";
  const nav = `<nav class="sc-nav${overlay ? "" : " always"}" id="scNav" aria-label="Cubby">
  <div class="sc-in">
    <a class="sc-logo" href="/" aria-label="Cubby home">${logo}Cubby</a>
    <span data-netswitch></span>
    <div class="sc-links">
      <a class="sc-opt" href="${home}#how"${cur("how")}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/></svg>How it works</a>
      <a href="/lab" data-testnet-href="/lab"${cur("lab")}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/></svg>Try to break it</a>
      <a class="sc-opt" href="/docs"${cur("docs")}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 7l-5 5 5 5M16 7l5 5-5 5"/></svg>Developers</a>
      <a class="sc-opt" href="/pricing"${cur("pricing")}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/></svg>Pricing</a>
      <a class="sc-opt" href="/faucet" data-testnet-href="/faucet"${cur("faucet")}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3c3 4 6 7 6 11a6 6 0 01-12 0c0-4 3-7 6-11z"/></svg>Test funds</a>
      <a class="sc-cta" href="/app" data-testnet-href="/app" data-testnet-label="Try it free"><span class="sc-roll" data-roll>Dashboard</span></a>
    </div>
  </div>
</nav>`;
  me.insertAdjacentHTML("afterend", nav);
  if (!overlay) document.body.classList.add("sc-pad");
  const bar = document.getElementById("scNav");
  if (overlay) { const f = () => bar.classList.toggle("solid", scrollY > 40); addEventListener("scroll", f, { passive: true }); f(); }

  // Rolling letters on the Dashboard button, same as the home page.
  const roll = (el) => {
    el.innerHTML = el.textContent.trim().split(" ").map((w) => `<span class="w">${[...w].map((c) => `<span class="ch" style="--dy:${(Math.random() * 10 - 5).toFixed(1)}px;--rot:${(Math.random() * 16 - 8).toFixed(1)}deg">${c}</span>`).join("")}</span>`).join("");
  };
  bar.querySelectorAll("[data-roll]").forEach(roll);
  window.cubbyRoll ||= roll;

  const foot = `<footer class="sc-foot">
  <div class="sc-in">
    <div class="cols">
      <div><a class="sc-logo" href="/">${logo}Cubby</a><p style="color:var(--c-mute);margin:10px 0 0;max-width:260px">Stablecoin virtual accounts on Stellar.</p></div>
      <div><h5>Product</h5><a href="/app" data-testnet-href="/app">Dashboard</a><a href="/pricing">Pricing</a><a href="/approver">Approver</a><a href="/faucet" data-testnet-href="/faucet">Test funds</a></div>
      <div><h5>Build</h5><a href="/docs">Docs</a><a href="/docs#api">REST API</a><a href="/docs#sdk">SDK</a><a href="https://github.com/blockchaincali/cubby" target="_blank" rel="noopener">GitHub</a><a href="https://github.com/blockchaincali/cubby/blob/main/contracts/vault/src/test.rs" target="_blank" rel="noopener">Contract tests</a></div>
      <div><h5>Verify</h5><a href="/lab" data-testnet-href="/lab">Vault Lab</a><a class="sc-vault" href="https://github.com/blockchaincali/cubby#proof" target="_blank" rel="noopener">Vault on Stellar Expert</a><a href="https://github.com/blockchaincali/cubby/releases/tag/vault-v1.0.0" target="_blank" rel="noopener">Verified build</a></div>
    </div>
    <div class="fine"><span class="sc-net">Running on Stellar.</span><span>Built on Stellar · Protocol 30</span></div>
  </div>
</footer>`;
  const addFoot = () => {
    document.querySelectorAll("[data-sc-footer]").length ? document.querySelector("[data-sc-footer]").outerHTML = foot : document.body.insertAdjacentHTML("beforeend", foot);
    fetch("/api/config").then((r) => r.json()).then((c) => {
      document.querySelectorAll(".sc-vault").forEach((a) => c.vaultUrl && (a.href = c.vaultUrl));
      document.querySelectorAll(".sc-net").forEach((s) => (s.textContent = `Vault live on Stellar ${c.network}.`));
    }).catch(() => {});
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", addFoot) : addFoot();
})();
