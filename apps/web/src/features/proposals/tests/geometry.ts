import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

/** Check the actual painted foreground and inherited opaque background of text in this panel.
 * The report contains geometry and colors only, never credentials, keys or record text. */
export async function geometry(page: Page, mode: string, state: string) {
  await page.evaluate(() => document.fonts.ready);
  const report = await page.locator(".pp").evaluate(container => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const paint = (color: string) => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); };
    const luminance = () => Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3)).reduce((sum, bit, i) => {
      const v = bit / 255;
      return sum + [.2126, .7152, .0722][i]! * (v <= .04045 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4));
    }, 0);
    const ratio = (element: Element) => {
      const layers: Element[] = [];
      for (let item: Element | null = element; item; item = item.parentElement) layers.unshift(item);
      paint("white");
      for (const node of layers) paint(getComputedStyle(node).backgroundColor);
      const bg = luminance();
      paint(getComputedStyle(element).color);
      const fg = luminance();
      return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
    };
    const clipping: string[] = [];
    const contrast: { item: string; ratio: number }[] = [];
    const targets: { item: string; width: number; height: number }[] = [];
    const name = (el: Element) => el.tagName.toLowerCase() + "." + String(el.className);
    const bounds = container.getBoundingClientRect();
    const watched = ".pp-head, .pp-search, .pp-filters, .pp-groups, .pd-timing, .pd-dock, .pd-refresh, .pd-batch-vote, .pd-vote, .pd-record";
    // On phones the dock deliberately bleeds through both gutters to reach the screen edges.
    if (bounds.left < 0 || bounds.right > window.innerWidth + 1 || document.documentElement.scrollWidth > window.innerWidth + 1) clipping.push("bounds");
    for (const element of container.querySelectorAll(watched)) {
      const box = element.getBoundingClientRect();
      if (box.left < -1 || box.right > window.innerWidth + 1 || element.scrollWidth > element.clientWidth + 1) clipping.push(name(element));
    }
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement;
      if (!node.textContent?.trim() || !el || !el.closest(watched) || el.closest('.os-sr, [aria-hidden="true"]')) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const boxes = [...range.getClientRects()].filter(box => box.width > 0);
      if (!boxes.length) continue;
      contrast.push({ item: name(el), ratio: Number(ratio(el).toFixed(3)) });
      if (boxes.some(box => box.left < -1 || box.right > window.innerWidth + 1)) clipping.push(name(el));
    }
    for (const target of container.querySelectorAll("a, button, summary, select, input")) {
      if (!target.closest(watched)) continue;
      const box = target.getBoundingClientRect();
      if (box.left < -1 || box.right > window.innerWidth + 1) clipping.push(name(target));
      if (box.width && box.height && target.matches("select, input")) contrast.push({ item: name(target), ratio: Number(ratio(target).toFixed(3)) });
      if (box.width && box.height) targets.push({ item: name(target), width: box.width, height: box.height });
    }
    return { width: innerWidth, clipping, contrast, targets };
  });
  if (process.env.INBOX_REPORT) {
    const file = join(process.env.INBOX_REPORT, "inbox-" + state + "-" + mode + "-" + report.width + "-controls.json");
    await writeFile(file, JSON.stringify(report, null, 2) + "\n");
  }
  expect(report.contrast.length).toBeGreaterThan(0);
  expect(report.contrast.filter(sample => sample.ratio < 4.5)).toEqual([]);
  expect(report.clipping).toEqual([]);
  expect(report.targets.filter(t => t.height < 44 || t.width < 44)).toEqual([]);
}
