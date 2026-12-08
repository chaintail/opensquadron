/*
 * Runs before the first paint (index.html loads it from the head; the CSP allows same-origin
 * scripts only, so it is a file, not inline).
 *
 * Palette: the choice stored in settings (`opensquadron.settings.v1`, field `theme`) sets
 * `data-theme` so the right palette paints first; no choice follows the system setting.
 *
 * Splash: Topaz's splash plays on the first open of a session, once, and never under reduced
 * motion. The class `os-splash-on` shows it; it is removed when its exit animation ends or after
 * `splash.removeAfterMs`, whichever comes first.
 */
(function () {
  var root = document.documentElement;
  try {
    var stored = JSON.parse(localStorage.getItem("opensquadron.settings.v1") || "null");
    var theme = stored && stored.theme;
    if (theme === "day" || theme === "night") root.setAttribute("data-theme", theme);
  } catch (e) {
    /* no storage: follow the system */
  }

  var seen = true;
  try {
    seen = sessionStorage.getItem("os-splash") === "1";
    sessionStorage.setItem("os-splash", "1");
  } catch (e) {
    seen = true;
  }
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var play = !seen && !reduced;
  if (play) root.classList.add("os-splash-on");

  document.addEventListener("DOMContentLoaded", function () {
    var meta = document.querySelector('meta[name="theme-color"]');
    var style = getComputedStyle(root);
    var base = style.getPropertyValue("--color-surface-base").trim();
    if (meta && base) meta.setAttribute("content", base);
    var splash = document.getElementById("os-splash");
    if (!splash) return;
    if (!play) {
      splash.remove();
      return;
    }
    var done = function () {
      root.classList.remove("os-splash-on");
      splash.remove();
    };
    splash.addEventListener("animationend", function (e) {
      if (e.target === splash) done();
    });
    var after = parseFloat(style.getPropertyValue("--splash-remove-after"));
    setTimeout(done, after > 0 ? after : 1900);
  });
})();
