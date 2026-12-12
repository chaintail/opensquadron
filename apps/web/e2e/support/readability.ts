import type { Locator } from "@playwright/test";
import { expect } from "@playwright/test";

/** A fast check for plain product surfaces, including those holding private
 * member data. Records tag and styling classes only. It cannot certify pixels
 * on top of images, shadows, gradients, transparency groups or overlapping
 * elements. Those still need a visual review. */
export async function measureSurface(root: Locator) {
  await expect(root).toBeVisible();
  return root.evaluate(async container => {
    await document.fonts.ready;
    const color = document.createElement("canvas");
    color.width = color.height = 1;
    const ctx = color.getContext("2d", { willReadFrequently: true })!;
    const ink = (value: string) => { ctx.fillStyle = value; ctx.fillRect(0, 0, 1, 1); };
    function luminance() {
      const pixels = ctx.getImageData(0, 0, 1, 1).data;
      return [.2126, .7152, .0722].reduce((sum, weight, index) => {
        const v = pixels[index]! / 255;
        return sum + weight * (v <= .04045 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4));
      }, 0);
    }
    const label = (el: Element) => el.localName + "." + [...el.classList].join(".");
    function contrast(el: Element) {
      const parents: Element[] = [];
      for (let e: Element | null = el; e; e = e.parentElement) parents.unshift(e);
      ink("white");
      for (const layer of parents) ink(getComputedStyle(layer).backgroundColor);
      const bg = luminance();
      const style = getComputedStyle(el);
      ink(style.color);
      const fg = luminance();
      const large = parseFloat(style.fontSize) >= (Number(style.fontWeight) >= 700 ? 18.67 : 24);
      return { ratio: (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05), minimum: large ? 3 : 4.5 };
    }
    const bounds = container.getBoundingClientRect();
    const clipped = new Set<string>();
    const lowContrast: { role: string; ratio: number; minimum: number }[] = [];
    const small: { role: string; width: number; height: number }[] = [];
    if (bounds.left < -1 || bounds.right > innerWidth + 1 || container.scrollWidth > container.clientWidth + 1) clipped.add("bounds");
    const hidden = (el: Element) => !!el.closest('.os-sr, [hidden], [inert], [aria-hidden="true"]') ||
      getComputedStyle(el).visibility !== "visible";
    const nodeList = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let text = 0, targets = 0;
    for (let node = nodeList.nextNode(); node; node = nodeList.nextNode()) {
      const el = node.parentElement;
      if (!node.textContent?.trim() || !el || hidden(el) || el.closest("svg,script,style")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const boxes = [...range.getClientRects()].filter(r => r.width && r.height);
      if (!boxes.length) continue;
      if (boxes.some(r => r.left < bounds.left - 1 || r.right > bounds.right + 1)) clipped.add(label(el));
      if (el.closest(":disabled")) continue;
      text++;
      const c = contrast(el);
      if (c.ratio < c.minimum) lowContrast.push({ role: label(el), minimum: c.minimum, ratio: +c.ratio.toFixed(3) });
    }
    for (const el of container.querySelectorAll("a[href],button,summary,input,select,textarea,[role=button],[role=switch]")) {
      if (hidden(el) || el.closest(":disabled")) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      // An associated enclosing label triggers the input over its full box.
      const tap = el instanceof HTMLInputElement && el.type === "checkbox" ? el.closest("label") ?? el : el;
      let { width, height } = tap.getBoundingClientRect();
      for (const pseudo of ["::after", "::before"]) {
        const style = getComputedStyle(tap, pseudo);
        if (style.position === "absolute" && !["none", "normal"].includes(style.content) && style.pointerEvents !== "none") {
          width = Math.max(width, parseFloat(style.width) || 0);
          height = Math.max(height, parseFloat(style.height) || 0);
        }
      }
      targets++;
      if (Math.round(width) < 44 || Math.round(height) < 44) small.push({ role: label(tap), width, height });
    }
    return { width: innerWidth, text, targets, clipped: [...clipped], lowContrast, small };
  });
}

export async function expectReadable(root: Locator) {
  const measurements = await measureSurface(root);
  expect(measurements.text).toBeGreaterThan(0);
  expect({ clipped: measurements.clipped, lowContrast: measurements.lowContrast, small: measurements.small })
    .toEqual({ clipped: [], lowContrast: [], small: [] });
  return measurements;
}
