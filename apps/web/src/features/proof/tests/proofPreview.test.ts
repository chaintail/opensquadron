import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { startProofPreview } from "./proofPreview.ts";

const web = fileURLToPath(new URL("../../../../", import.meta.url));
const script = '<script type="module" crossorigin src="/assets/index-0123.js"></script>';

function example(dir: string) {
  writeFileSync(join(dir, "index.html"), script);
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "index-0123.js"), "export {}");
}

test("parallel starts compile into distinct clean outputs and tear down only their own server and assets", async () => {
  const paths = new Set<string>();
  const listening = new Map<number, string>();
  const runtime = {
    async build(out: string) {
      assert.notEqual(out, join(web, "dist"));
      assert.deepEqual(readdirSync(out), []);
      paths.add(out);
      example(out);
    },
    async listen(out: string, port: number) {
      assert.ok(paths.has(out));
      listening.set(port, out);
      return { async close() {
        assert.ok(existsSync(out));
        assert.ok(listening.delete(port));
      } };
    },
  };
  const [close1, close2] = await Promise.all([startProofPreview(1341, undefined, runtime), startProofPreview(1342, undefined, runtime)]);
  const a = listening.get(1341)!, b = listening.get(1342)!;
  try {
    assert.equal(paths.size, 2);
    await close1();
    await close1();
    assert.ok(!existsSync(a) && existsSync(b));
  } finally {
    await Promise.all([close1(), close2()]);
  }
  assert.ok(!existsSync(b));
  assert.equal(listening.size, 0);
});

test("an explicit path is read-only and an invalid or incomplete one cannot fall back to an earlier build", async t => {
  const dir = mkdtempSync(join(tmpdir(), "explicit proof "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let served = 0;
  const runtime = {
    async build() { assert.fail("Unexpected rebuild"); },
    async listen(out: string) {
      assert.equal(out, dir);
      served++;
      return { async close() {} };
    },
  };
  for (const path of ["", " ", join(dir, "absent"), dir]) await assert.rejects(startProofPreview(1341, path, runtime), /index.html|empty/);
  for (const html of ['<script type="module" src="/src/main.ts"></script>', script]) {
    writeFileSync(join(dir, "index.html"), html);
    await assert.rejects(startProofPreview(1341, dir, runtime), /compiled/);
    assert.equal(readFileSync(join(dir, "index.html"), "utf8"), html);
  }
  example(dir);
  for (const path of [dir, relative(web, dir)]) {
    const close = await startProofPreview(1341, path, runtime);
    await close();
    assert.equal(readFileSync(join(dir, "index.html"), "utf8"), script);
  }
  assert.equal(served, 2);
});

test("build, validation, port and server shutdown failures all clean up the owned directory", async () => {
  for (const fail of ["build", "entry", "port", "shutdown"]) {
    let path = "";
    await assert.rejects(async () => {
      const close = await startProofPreview(1341, undefined, {
        async build(out) {
          path = out;
          if (fail === "build") throw new Error(fail);
          if (fail !== "entry") example(out);
        },
        async listen() {
          if (fail === "port") throw new Error(fail);
          return { async close() { throw new Error("shutdown"); } };
        },
      });
      await close();
    }, fail === "entry" ? /index.html/ : new RegExp(fail));
    assert.ok(path && !existsSync(path));
  }
});
