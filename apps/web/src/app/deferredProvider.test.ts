import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultSettings, endpointPair } from "./settings.ts";
import { createDeferredProvider } from "./deferredProvider.ts";
import { FONT_LOADS } from "./fonts.ts";

const ready = () => ({ ...defaultSettings({ serverUrl: "" }), rpcPrimary: "https://one.example", rpcSecondary: "https://two.invalid" });
const fresh = () => ({ signal: new AbortController().signal });

test("the welcome starts just the OS Sans faces used by its header, text and controls", () => {
  assert.deepEqual(FONT_LOADS, ['400 1em "OS Sans"', '600 1em "OS Sans"', '700 1em "OS Sans"']);
});

test("missing providers still refuse discovery, even with no member, before the reader loads", async () => {
  const provider = createDeferredProvider(defaultSettings({ serverUrl: "" }), null, () => null, async () => assert.fail("loaded account reader"));
  await assert.rejects(provider.read("useSquadrons", {}, fresh()), /second independent RPC/);
});

test("anonymous startup asks for no decoder, then watch and wallet scopes load independently", async () => {
  const settings = ready();
  assert.ok(endpointPair(settings).ok);
  const scopes: (string | null)[] = [];
  let member: string | null = null;
  let loads = 0;
  const scope = (watching: string | null) => createDeferredProvider(settings, watching, () => member, async () => {
    loads++;
    return (saved, watch, current) => {
      assert.equal(saved.rpcPrimary, "https://one.example");
      return { async read() {
        scopes.push(watch ?? current!());
        throw new Error("read");
      } };
    };
  });
  const wallet = scope(null), watched = scope("watch");
  settings.rpcPrimary = "https://changed.invalid";
  assert.deepEqual(await wallet.read("useSquadrons", {}, fresh()), []);
  assert.equal(loads, 0);
  await assert.rejects(watched.read("useSquadrons", {}, fresh()), /^Error: read$/);
  member = "one";
  await Promise.all([0, 1].map(() => assert.rejects(wallet.read("useSquadrons", {}, fresh()), /^Error: read$/)));
  member = "two";
  await assert.rejects(wallet.read("useSquadrons", {}, fresh()), /^Error: read$/);
  member = null;
  assert.deepEqual(await wallet.read("useSquadrons", {}, fresh()), []);
  await assert.rejects(wallet.read("useVenueMarkets", {}, fresh()), /^Error: read$/);
  assert.deepEqual(scopes, ["watch", "one", "one", "two", null]);
  assert.equal(loads, 2);
});

test("a cancelled read releases promptly while another request awaits the same import", async () => {
  const readyToLoad = Promise.withResolvers<void>();
  const loaded = Promise.withResolvers<void>();
  let reads = 0;
  const provider = createDeferredProvider(ready(), null, () => "one", async () => {
    readyToLoad.resolve();
    await loaded.promise;
    return () => ({ async read() { reads++; throw new Error("read"); } });
  });
  const pending = new AbortController();
  const first = provider.read("useSquadrons", {}, pending);
  const second = provider.read("useVenueMarkets", {}, fresh());
  await readyToLoad.promise;
  pending.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(reads, 0);
  loaded.resolve();
  await assert.rejects(second, /^Error: read$/);
  assert.equal(reads, 1);
});

test("member changes during an import cannot reassign discovery to another wallet", async () => {
  let member = "one";
  let reads = 0;
  const provider = createDeferredProvider(ready(), null, () => member, async () => {
    member = "two";
    return () => ({ async read() { reads++; throw new Error("read"); } });
  });
  await assert.rejects(provider.read("useSquadrons", {}, fresh()), { name: "AbortError" });
  assert.equal(reads, 0);
  await assert.rejects(provider.read("useSquadrons", {}, fresh()), /^Error: read$/);
  assert.equal(reads, 1);
});

test("a failed import leaves a retryable, nonsecret error", async () => {
  let calls = 0;
  const provider = createDeferredProvider(ready(), null, () => "one", async () => {
    if (!calls++) throw new Error("private URL");
    return () => ({ async read() { throw new Error("read"); } });
  });
  await assert.rejects(provider.read("useSquadrons", {}, fresh()), { message: "Couldn’t load account data. Check your connection and reload the page." });
  await assert.rejects(provider.read("useSquadrons", {}, fresh()), /^Error: read$/);
  assert.equal(calls, 2);
});
