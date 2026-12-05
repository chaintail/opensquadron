import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { settleWhenStill } from "../src/components/sheet.ts";
import { kitCss } from "../src/styles.ts";

type Fake = { playState: string; finished: Promise<unknown>; end(ok?: boolean): void };

function animation(): Fake {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const a: Fake = {
    playState: "running",
    finished: new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    }),
    end(ok = true) {
      a.playState = ok ? "finished" : "idle";
      if (ok) resolve();
      else reject(new Error("AbortError"));
    },
  };
  a.finished.catch(() => undefined);
  return a;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("sheet settles at once with nothing running: reduced motion past its fade, or no animation API", () => {
  let n = 0;
  settleWhenStill({ getAnimations: () => [] }, () => n++);
  settleWhenStill({}, () => n++);
  assert.equal(n, 2);
});

test("sheet settles only after every entrance animation ends (phone rise; dialog fade and scale)", async () => {
  const rise = animation();
  let settled = false;
  settleWhenStill({ getAnimations: () => [rise].filter((a) => a.playState === "running") }, () => (settled = true));
  await tick();
  assert.equal(settled, false, "a hold pressed during the rise must still see an unsettled sheet");
  rise.end();
  await tick();
  assert.equal(settled, true);

  const fade = animation();
  const scale = animation();
  let dialog = false;
  settleWhenStill({ getAnimations: () => [fade, scale] }, () => (dialog = true));
  fade.end();
  await tick();
  assert.equal(dialog, false);
  scale.end();
  await tick();
  assert.equal(dialog, true);
});

test("a cancelled animation still settles the sheet; a cancel stops the look", async () => {
  const rise = animation();
  let settled = false;
  settleWhenStill({ getAnimations: () => [rise] }, () => (settled = true));
  rise.end(false);
  await tick();
  assert.equal(settled, true);

  const other = animation();
  let late = false;
  const stop = settleWhenStill({ getAnimations: () => [other] }, () => (late = true));
  stop();
  other.end();
  await tick();
  assert.equal(late, false);
});

test("the sheet no longer listens for keyframe names; the names it would have needed exist", () => {
  const src = readFileSync(new URL("../src/components/sheet.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /animationName/);
  assert.match(src, /dataset\.settled/);
  for (const name of ["os-sheet-rise", "os-dialog-in", "os-fade-in"]) assert.match(kitCss, new RegExp(`@keyframes ${name}\\{`));
});
