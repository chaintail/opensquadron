import { test, expect } from "@playwright/test";
import { expectReadable, measureSurface } from "./support/readability.ts";

test("the readability instrument catches clipping, faint type and small controls without recording text", async ({ page }) => {
  await page.setContent('<main style="color: black; background: white">' +
    '<p style="color: white">Private treasury line</p>' +
    '<button style="width: 20px; height: 20px" aria-label="Test"></button>' +
    '<div style="width: 150vw; height: 1em"></div></main>');
  const root = page.locator("main");
  const result = await measureSurface(root);
  expect(result.clipped).toContain("bounds");
  expect(result.lowContrast).toEqual([{ role: "p.", ratio: 1, minimum: 4.5 }]);
  expect(result.small).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain("Private");
  await page.setContent('<main style="color: black; background: white"><p>Clear</p>' +
    '<label style="display: block; padding: 1.5em"><input type="checkbox"> Notify me</label></main>');
  const clear = await expectReadable(root);
  expect(clear.targets).toBe(1);
});
