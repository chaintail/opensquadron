import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultSettings, serialize, STORAGE_KEY } from "./settings.ts";
import { createSettingsStore } from "./settingsStore.ts";

const env = { serverUrl: "https://rpc.example" };
const defaults = defaultSettings(env);
const dev = { ...defaults, network: "devnet" as const, theme: "night" as const };
const denied = (): never => { throw new Error("Storage unavailable"); };

test("blocked access and failed reads do not stop startup", () => {
  for (const open of [denied, () => ({ getItem: denied, setItem: denied, removeItem: denied })]) {
    const store = createSettingsStore(open, env);
    assert.deepEqual(store.read(), { settings: defaults, temporary: true });
    assert.deepEqual(store.save(dev), { settings: dev, temporary: true });
    assert.deepEqual(store.read().settings, dev);
    assert.deepEqual(store.save(null), { settings: defaults, temporary: true });
  }
});

test("a failed write cannot change the wallet's current network back to a saved value", () => {
  let raw: string | null = serialize(defaults);
  let blocked = true;
  const backend = {
    getItem(key: string) { assert.equal(key, STORAGE_KEY); return raw; },
    setItem(_key: string, value: string) { if (blocked) denied(); raw = value; },
    removeItem() { if (blocked) denied(); raw = null; },
  };
  const store = createSettingsStore(() => backend, env);
  assert.deepEqual(store.read(), { settings: defaults, temporary: false });
  assert.equal(store.save(dev).temporary, true);
  assert.deepEqual(store.read().settings, dev);
  blocked = false;
  assert.equal(store.save(dev).temporary, false);
  assert.deepEqual(createSettingsStore(() => backend, env).read().settings, dev);
  raw = serialize(defaults);
  assert.deepEqual(store.read().settings, defaults, "honor other tabs after saving succeeds");
  raw = serialize(dev);
  assert.deepEqual(store.read().settings, dev);
  blocked = true;
  assert.deepEqual(store.save(null), { settings: defaults, temporary: true });
  assert.deepEqual(store.read().settings, defaults);
  blocked = false;
  assert.equal(store.save(null).temporary, false);
  assert.equal(raw, null);
});

test("a read failure preserves the last network and a silent write failure is disclosed", () => {
  let canRead = true;
  const backend = {
    getItem() { return canRead ? serialize(dev) : denied(); },
    setItem() {}, removeItem() {},
  };
  const store = createSettingsStore(() => backend, env);
  assert.deepEqual(store.read().settings, dev);
  canRead = false;
  assert.deepEqual(store.read(), { settings: dev, temporary: true });
  canRead = true;
  assert.equal(store.save(defaults).temporary, true);
  assert.equal(store.read().settings.network, defaults.network);
  assert.equal(store.save(null).temporary, true);
});
