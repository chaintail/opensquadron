import { test } from "node:test";
import assert from "node:assert/strict";
import { API } from "typescript/unstable/sync";
import { checkRiskPackage, floatViolations } from "./lint-no-float.ts";

function lint(text: string): string[] {
  const path = "/risk-lint-case.ts";
  const api = new API({ fs: {
    fileExists: (file) => file === path ? true : undefined,
    readFile: (file) => file === path ? text : undefined,
  } });
  try {
    const snapshot = api.updateSnapshot({ openFiles: [path] });
    const project = snapshot.getDefaultProjectForFile(path);
    const source = project?.program.getSourceFile(path);
    if (!source || !project) throw new Error("Lint case unavailable");
    const errors = floatViolations(source, project.checker);
    snapshot.dispose();
    return errors;
  } finally { api.close(); }
}

test("package-wide no-float rule: all production areas including future hedge and treasury", () => {
  const result = checkRiskPackage();
  assert.ok(result.files.some((file) => file.endsWith("/hedge/index.ts")));
  assert.ok(result.files.some((file) => file.endsWith("/treasury/index.ts")));
  assert.deepEqual(result.errors, []);
});

test("no-float rule rejects conversions, number arithmetic, noninteger literals and runtime dependencies", () => {
  for (const source of [
    'const price = 0.1;', 'const price = Number("1.2");', 'const price = parseFloat("1.2");',
    'const convert = Number; const price = convert("1.2");', 'const price = globalThis["parseFloat"]("1.2");',
    'const price = parseInt("12");', 'const price = Math.random();', 'const price = 1 / 3;',
    'const price = 1 + 2;', 'let price = 1; price *= 3;', 'let price = 1; price++;',
    'const f = (price: number) => -price;', 'const f = (price: string) => +price;',
    'const f = (price: number | string) => price * 2;', 'const f = (price: any) => price / 2;',
    'const price = NaN;', 'const price = Infinity;', 'const price = 9007199254740993;',
    'import { price } from "external";', 'const dependency = import("external");',
    'const dependency = require("external");', 'const price = eval("0.1");',
    'let price = 1; price >>= 2;',
    'const price = "1" / "3";', 'export * from "external";',
  ]) assert.ok(lint(source).length > 0, source);
});

test("no-float rule permits exact bigint arithmetic, type imports and integer metadata checks", () => {
  assert.deepEqual(lint('import type { Exact } from "@opensquadron/contracts"; const total = 123n * 10n; const places = 8; Number.isSafeInteger(places); const zero = "0";'), []);
});
