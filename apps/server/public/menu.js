// Hamburger menu: any button.burger[aria-controls] opens the panel it names. Closes on a link tap,
// outside tap or Escape.
(() => {
  for (const btn of document.querySelectorAll("button.burger[aria-controls]")) {
    const menu = document.getElementById(btn.getAttribute("aria-controls"));
    if (!menu) continue;
    const scrim = Object.assign(document.createElement("div"), { className: "menu-scrim" });
    document.body.appendChild(scrim);
    const set = (open) => {
      btn.setAttribute("aria-expanded", String(open));
      menu.classList.toggle("open", open); scrim.classList.toggle("open", open);
      if (open) menu.querySelector("a")?.focus({ preventScroll: true });
    };
    btn.addEventListener("click", () => set(btn.getAttribute("aria-expanded") !== "true"));
    scrim.addEventListener("click", () => set(false));
    menu.addEventListener("click", (e) => { if (e.target.closest("a")) set(false); });
    addEventListener("keydown", (e) => { if (e.key === "Escape") set(false); });
    addEventListener("resize", () => { if (innerWidth > 760) set(false); });
  }
})();
