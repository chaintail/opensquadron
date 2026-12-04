/**
 * A toast that outlives the screen: the proposal opens right after it is created, so the message
 * lives on the page, not in the Send screen. Same words and roles as the rest of the kit.
 */
export function showToast(text: string, ms = 3200): void {
  const el = document.createElement("div");
  el.className = "s07-toast";
  el.setAttribute("role", "status");
  el.dataset.testid = "s07-toast";
  el.textContent = text;
  document.body.appendChild(el);
  window.setTimeout(() => {
    el.classList.add("is-leaving");
    window.setTimeout(() => el.remove(), 260);
  }, ms);
}
