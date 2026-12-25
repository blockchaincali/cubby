// Mainnet / Testnet switch, shared by every page.
// Any element with [data-netswitch] becomes a two-way toggle that jumps to the same page on the
// other network's server (from /api/config → links). Elements with [data-testnet-href="/path"]
// get pointed at that path on the testnet server when this page is on mainnet.
(async () => {
  let cfg;
  try { cfg = await (await fetch("/api/config")).json(); } catch { return; }
  const here = cfg.network === "mainnet" ? "mainnet" : "testnet";
  const other = here === "mainnet" ? "testnet" : "mainnet";
  const otherUrl = cfg.links?.[other];
  document.documentElement.dataset.net = here;
  // Invoice ids differ between networks, so a pay link maps to the other dashboard instead.
  const samePath = () => (location.pathname.startsWith("/pay/") ? "/app" : location.pathname) + location.hash;

  document.querySelectorAll("[data-netswitch]").forEach((el) => {
    if (!otherUrl) { el.hidden = true; return; }
    el.classList.add("netswitch");
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", "Network");
    const btn = (net, label, title) => net === here
      ? `<span class="on ${net}" aria-current="true" title="${title}">${label}</span>`
      : `<a class="${net}" href="${otherUrl.replace(/\/$/, "")}${samePath()}" title="${title}">${label}</a>`;
    el.innerHTML = btn("mainnet", "Mainnet", "Real USDC on Stellar mainnet") + btn("testnet", "Testnet", "Free test money, nothing real");
  });

  document.querySelectorAll("[data-testnet-href]").forEach((a) => {
    if (here !== "mainnet") return;
    if (!cfg.links?.testnet) { a.hidden = true; return; }
    a.href = cfg.links.testnet.replace(/\/$/, "") + a.dataset.testnetHref;
    if (a.dataset.testnetText) a.textContent = a.dataset.testnetText;
    const label = a.dataset.testnetLabel, roll = a.querySelector("[data-roll]");
    if (label && roll) { roll.textContent = label; window.cubbyRoll?.(roll); }
    else if (label) a.textContent = label;
  });
  document.querySelectorAll("[data-only]").forEach((el) => { if (el.dataset.only !== here) el.hidden = true; });
  window.dispatchEvent(new CustomEvent("cubby:net", { detail: { cfg, here, otherUrl } }));
})();
