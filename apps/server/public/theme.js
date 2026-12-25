// Light / dark switch, shared by every page. The choice is remembered in this browser.
(() => {
  const root = document.documentElement;
  const meta = document.querySelector('meta[name="theme-color"]');
  const paint = () => { if (meta) meta.content = root.dataset.theme === "light" ? "#F6F6F3" : "#050505"; };
  const set = (t) => {
    root.classList.add("theming"); root.dataset.theme = t; paint();
    try { localStorage.setItem("cubby.theme", t); } catch {}
    document.querySelectorAll(".themebtn").forEach(label);
    window.dispatchEvent(new CustomEvent("cubby:theme", { detail: t }));
    setTimeout(() => root.classList.remove("theming"), 400);
  };
  const label = (b) => { const l = root.dataset.theme === "light"; b.setAttribute("aria-label", l ? "Switch to dark theme" : "Switch to light theme"); b.title = b.getAttribute("aria-label"); };
  const make = () => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "themebtn";
    b.innerHTML = '<svg class="moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 019.5 4 8 8 0 1020 14.5z"/></svg><svg class="sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
    b.addEventListener("click", () => set(root.dataset.theme === "light" ? "dark" : "light"));
    label(b); return b;
  };
  paint();
  // One button next to the network switch in each page's header, one in the phone menu.
  const head = [...document.querySelectorAll("[data-netswitch]")].find((el) => !el.closest(".mfoot,.menu,.menunet"));
  if (head) head.insertAdjacentElement("afterend", make());
  else { const links = document.querySelector(".nav .links"); if (links) links.insertBefore(make(), links.querySelector(".cta")); }
  document.querySelectorAll(".mfoot").forEach((f) => f.insertBefore(make(), f.firstChild));
})();
