/** A toast that outlives the screen: the proposal opens right after it is created. */
export function showToast(text: string, ms = 3200): void {
  const el = document.createElement("div");
  el.className = "im-toast";
  el.setAttribute("role", "status");
  el.dataset.testid = "s14-toast";
  el.textContent = text;
  document.body.appendChild(el);
  window.setTimeout(() => {
    el.classList.add("is-leaving");
    window.setTimeout(() => el.remove(), 260);
  }, ms);
}
