/**
 * A toast that outlives the screen: the proposal opens right after it is created, so the message
 * lives on the page, not in this screen. It uses the kit's toast classes, which the shell loads.
 */
import { TOAST_MS } from "@opensquadron/ui-web";

const EXIT_MS = 260;

export function showToast(text: string, ms = TOAST_MS + 1600): void {
  const el = document.createElement("div");
  el.className = "os-toast os-t-label";
  el.setAttribute("role", "status");
  el.dataset.testid = "wc-toast";
  const span = document.createElement("span");
  span.textContent = text;
  el.appendChild(span);
  document.body.appendChild(el);
  window.setTimeout(() => {
    el.classList.add("is-leaving");
    window.setTimeout(() => el.remove(), EXIT_MS);
  }, ms);
}
