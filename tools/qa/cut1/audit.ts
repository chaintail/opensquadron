import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Fraction } from "./fraction.ts";
import type { Round } from "./fraction.ts";

export function audit(t: TestContext) {
  let comparisons = 0;
  const fields: Record<string, number> = {};
  return {
    equal(field: string, actual: string, rational: Fraction, precision?: { places: number; rounding: Round }) {
      const expected = precision ? rational.at(precision.places, precision.rounding) : rational.exact();
      assert.equal(actual, expected, `${field}: ${rational.n}/${rational.d}`);
      // Equality above also checks canonical decimal formatting; drift is compared as a fraction.
      assert.equal(Fraction.decimal(actual).minus(Fraction.decimal(expected)).n, 0n, field);
      comparisons++;
      fields[field.split(":")[0]!] = (fields[field.split(":")[0]!] ?? 0) + 1;
    },
    finish() { t.diagnostic(`QA09_ORACLE ${JSON.stringify({ test: t.name, comparisons, drift: "0", fields })}`); },
  };
}
