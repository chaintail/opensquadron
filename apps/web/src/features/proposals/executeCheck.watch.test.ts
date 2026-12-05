/**
 * The S10 execute check over time (QA-03a residual, MEDIUM-2 and R3): after the fast rechecks an
 * unconfirmed check keeps running at the slow rate while the dock is open, wakes with the page, never
 * runs while the page is hidden, and leaves nothing behind when the dock closes. The answers are real
 * checks from the local chain; the clock is node's fake timers.
 */
import { mock, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import type { SimulationCheck } from "@opensquadron/contracts";
import { FIXTURE_OBSERVED_AT } from "../../data/fixture/index.ts";
import { createSignEngine } from "../sign/engine.ts";
import { LocalChain } from "../sign/fixture/chain.ts";
import type { LocalScenario } from "../sign/fixture/chain.ts";
import { relocatedData } from "../sign/fixture/world.ts";
import { checkExecute, FAILED_RECHECK_MS, LOCKED_RECHECK_MS, MAX_RECHECKS, SLOW_RECHECK_MS, watchExecuteCheck } from "./executeCheck.ts";
import type { CheckPage } from "./executeCheck.ts";
import { dockState } from "./model.ts";

const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const data = relocatedData();

async function realCheck(scenario: LocalScenario, unlocked: boolean): Promise<SimulationCheck> {
  let t = 1_000_000;
  const chain = new LocalChain({ snapshot: data.snapshot, proposals: data.proposals, startAt: FIXTURE_OBSERVED_AT, now: () => t, scenario: () => scenario });
  const engine = createSignEngine({ rpc: chain, decode: chain.decode, readers: chain.readers(), now: () => t });
  if (unlocked) t += 400_000;
  return checkExecute(engine, data.snapshot.multisig, "5", CONTROLLER);
}

/** Neither endpoint answers: the check throws, and the watcher turns it into an unconfirmed check. */
const DOWN_ERROR: unknown = await realCheck({ down: true }, true).then(
  () => assert.fail("a down chain answered"),
  (e: unknown) => e,
);
const down = () => Promise.reject(DOWN_ERROR);
const LOCKED = await realCheck({}, false);
const CONFIRMED = await realCheck({}, true);

function canExecute(check: SimulationCheck | undefined): boolean {
  const five = data.proposals.find((p) => p.index === "5")!;
  const state = dockState({ ...five, executeCheck: check, executableAt: FIXTURE_OBSERVED_AT }, data.snapshot, { key: CONTROLLER, canSign: true }, FIXTURE_OBSERVED_AT + 1000);
  return state.kind === "ready" && state.canExecute;
}

/** Fake timers, a page that can be hidden and woken, and a count of live timers and listeners. */
function rig(t: TestContext, answer: () => SimulationCheck | Promise<SimulationCheck>) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    const id = set(() => {
      live.delete(id);
      fn();
    }, ms);
    live.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    live.delete(id);
    clear(id);
  }) as typeof clearTimeout;
  t.after(() => {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
    mock.timers.reset();
  });
  let hidden = false;
  const wakes = new Set<() => void>();
  const page: CheckPage = {
    hidden: () => hidden,
    listen(wake) {
      wakes.add(wake);
      return () => void wakes.delete(wake);
    },
  };
  const r = {
    requests: 0,
    shown: [] as SimulationCheck[],
    live,
    wakes,
    page,
    last: () => r.shown.at(-1),
    hide: () => void (hidden = true),
    /** Becomes visible (or online) again: the browser fires the wake. */
    wake: () => {
      hidden = false;
      for (const w of [...wakes]) w();
    },
    start: () =>
      watchExecuteCheck(
        () => {
          r.requests += 1;
          return Promise.resolve(answer());
        },
        (c) => void r.shown.push(c),
        page,
      ),
    /** Lets the answers in flight settle. */
    flush: async () => {
      for (let i = 0; i < 5; i += 1) await new Promise((done) => setImmediate(done));
    },
    /** Moves the fake clock `ms` forward, a second at a time, settling answers as it goes. */
    pass: async (ms: number) => {
      for (let s = 0; s < ms; s += 1000) {
        mock.timers.tick(Math.min(1000, ms - s));
        await r.flush();
      }
    },
  };
  return r;
}

const FAST_FAILED_MS = MAX_RECHECKS * FAILED_RECHECK_MS;
const FAST_LOCKED_MS = MAX_RECHECKS * LOCKED_RECHECK_MS;

test("an endpoint that fails past the fast rechecks and then recovers opens Execute without a reload", async (t) => {
  let failing = true;
  const r = rig(t, () => (failing ? down() : CONFIRMED));
  const stop = r.start();
  await r.flush();
  await r.pass(FAST_FAILED_MS + 5 * 60_000);
  assert.equal(r.last()?.verdict, "unconfirmed");
  assert.equal(canExecute(r.last()), false);
  assert.equal(r.last()?.error, "Neither endpoint answered.");
  failing = false;
  await r.pass(SLOW_RECHECK_MS);
  assert.deepEqual(r.last(), CONFIRMED);
  assert.equal(canExecute(r.last()), true);
  // A confirmed check stands: no more requests.
  const sent = r.requests;
  await r.pass(10 * 60_000);
  assert.equal(r.requests, sent);
  stop();
});

test("a lock that outlasts the fast rechecks opens Execute once it lifts, without a reload", async (t) => {
  let locked = true;
  const r = rig(t, () => (locked ? LOCKED : CONFIRMED));
  const stop = r.start();
  await r.flush();
  await r.pass(FAST_LOCKED_MS + 3 * 60_000);
  assert.equal(r.last()?.reason, "locked");
  assert.equal(canExecute(r.last()), false);
  locked = false;
  await r.pass(SLOW_RECHECK_MS);
  assert.equal(canExecute(r.last()), true);
  stop();
});

test("after the fast rechecks a failing check runs once a minute", async (t) => {
  const r = rig(t, down);
  const stop = r.start();
  await r.flush();
  await r.pass(FAST_FAILED_MS);
  assert.equal(r.requests, 1 + MAX_RECHECKS);
  await r.pass(10 * 60_000);
  assert.equal(r.requests, 1 + MAX_RECHECKS + 10);
  stop();
});

test("a wake while a check is in flight starts no second one; it runs once that one answers", async (t) => {
  let answer: (c: SimulationCheck) => void = () => {};
  const q = rig(t, () => new Promise<SimulationCheck>((done) => (answer = done)));
  const end = q.start();
  await q.flush();
  q.wake();
  q.wake();
  await q.flush();
  assert.equal(q.requests, 1);
  answer({ scope: "execute", verdict: "unconfirmed", error: "Neither endpoint answered.", diffs: [] });
  await q.flush();
  assert.equal(q.requests, 2);
  end();
});

test("a hidden page sends no request, and becoming visible or online checks once at once", async (t) => {
  const r = rig(t, down);
  r.hide();
  const stop = r.start();
  await r.pass(FAST_FAILED_MS + 10 * 60_000);
  assert.equal(r.requests, 0);
  r.wake();
  await r.flush();
  assert.equal(r.requests, 1);
  // Hidden again in the slow phase: due rechecks wait for the page.
  await r.pass(FAST_FAILED_MS);
  r.hide();
  const sent = r.requests;
  await r.pass(10 * 60_000);
  assert.equal(r.requests, sent);
  r.wake();
  await r.flush();
  assert.equal(r.requests, sent + 1);
  // Online again while a recheck is pending: one check at once.
  r.wake();
  await r.flush();
  assert.equal(r.requests, sent + 2);
  stop();
});

test("closing the dock leaves no timer or listener and sends nothing after", async (t) => {
  const r = rig(t, down);
  const stop = r.start();
  await r.flush();
  await r.pass(FAST_FAILED_MS + 60_000);
  assert.equal(r.live.size, 1);
  assert.equal(r.wakes.size, 1);
  stop();
  assert.equal(r.live.size, 0);
  assert.equal(r.wakes.size, 0);
  const sent = r.requests;
  await r.pass(60 * 60_000);
  assert.equal(r.requests, sent);
});

test("closing the dock with a check in flight shows nothing after and starts nothing", async (t) => {
  let answer: (c: SimulationCheck) => void = () => {};
  const q = rig(t, () => new Promise<SimulationCheck>((done) => (answer = done)));
  const end = q.start();
  await q.flush();
  assert.equal(q.requests, 1);
  end();
  answer(CONFIRMED);
  await q.pass(60 * 60_000);
  assert.equal(q.shown.length, 0);
  assert.equal(q.requests, 1);
  assert.equal(q.live.size, 0);
});
