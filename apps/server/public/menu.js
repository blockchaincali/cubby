// Hamburger menu: button.burger[aria-controls] opens a full-screen menu. It closes on its own
// close button, a link tap, Escape, or when the screen gets wide.
(() => {
  for (const btn of document.querySelectorAll("button.burger[aria-controls]")) {
    const menu = document.getElementById(btn.getAttribute("aria-controls"));
    if (!menu) continue;
    const set = (open) => {
      btn.setAttribute("aria-expanded", String(open));
      menu.classList.toggle("open", open);
      document.body.classList.toggle("menu-open", open);
      if (open) menu.querySelector("[data-close]")?.focus({ preventScroll: true }); else btn.focus({ preventScroll: true });
    };
    btn.addEventListener("click", () => set(true));
    menu.addEventListener("click", (e) => { if (e.target.closest("a,[data-close]")) set(false); });
    addEventListener("keydown", (e) => { if (e.key === "Escape" && menu.classList.contains("open")) set(false); });
    addEventListener("resize", () => { if (innerWidth > 760 && menu.classList.contains("open")) set(false); });
  }
})();
