/**
 * The palette on screen. Night is the default palette; day follows a light system setting unless
 * the person chose night, and is forced when they chose day (`Settings.theme`). The token CSS keys
 * the day palette on `data-theme` (see tokens.ts), so this module only sets that attribute, the
 * `theme-color` meta (the active `surface.base`) and suppresses transitions for the switch, as
 * Onyx's `setTheme` does. `public/boot.js` does the same before the first paint.
 */
import type { Theme } from "./settings.ts";

export type Palette = "day" | "night";

const LIGHT = "(prefers-color-scheme: light)";

export function systemPalette(): Palette {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(LIGHT).matches ? "day" : "night";
}

/** The palette a choice resolves to. */
export function resolvePalette(theme: Theme | undefined, system: Palette): Palette {
  return theme === "day" || theme === "night" ? theme : system;
}

/** The value of `data-theme` for a choice: none for the system setting. */
export function themeAttribute(theme: Theme | undefined): Palette | null {
  return theme === "day" || theme === "night" ? theme : null;
}

/** Applies a choice to the document. `instant` drops every transition for the frame of the switch. */
export function applyTheme(theme: Theme | undefined, instant = true): Palette {
  const root = document.documentElement;
  const attr = themeAttribute(theme);
  let guard: HTMLStyleElement | null = null;
  if (instant && root.getAttribute("data-theme") !== attr) {
    guard = document.createElement("style");
    guard.textContent = "*,*::before,*::after{transition:none!important}";
    document.head.appendChild(guard);
  }
  if (attr) root.setAttribute("data-theme", attr);
  else root.removeAttribute("data-theme");
  const palette = resolvePalette(theme, systemPalette());
  syncThemeColor();
  if (guard) {
    void document.body?.offsetHeight;
    const g = guard;
    requestAnimationFrame(() => requestAnimationFrame(() => g.remove()));
  }
  return palette;
}

/** Sets `<meta name="theme-color">` to the active `color.surface.base`. */
export function syncThemeColor(): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;
  const base = getComputedStyle(document.documentElement).getPropertyValue("--color-surface-base").trim();
  if (base) meta.content = base;
}

/** Calls `onChange` when the system setting flips between light and dark. */
export function watchSystem(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => undefined;
  const m = window.matchMedia(LIGHT);
  m.addEventListener("change", onChange);
  return () => m.removeEventListener("change", onChange);
}
