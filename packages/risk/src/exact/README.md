# Exact arithmetic

`add`, `subtract`, `multiply`, `sum`, `compare`, `abs`, `negate` and `normalize` operate on contract `Exact` strings. Coefficients and scales are BigInt. Results are canonical decimals without trailing fraction zeros or negative zero. Exponents, leading zeros, plus signs, whitespace and numeric inputs are rejected.

`divide(a, b, { places, rounding })` and `quantize(value, { places, rounding })` require explicit precision and rounding. Modes are `towardZero`, `awayFromZero`, `floor`, `ceil` and `halfEven`. Half-even rounds ties to an even final retained digit for either sign. Division by zero fails. Precision must be a safe nonnegative integer of at most 10000 places.

`fromRaw(raw, decimals)` converts contract `U64` units without rounding. `toRaw(value, decimals, rounding)` requires an explicit dust-rounding policy and rejects negative amounts or u64 overflow. Decimals must be an integer from 0 through 255. Money never passes through a JavaScript number; only metadata uses integer number arguments.

The package test runs the no-float rule automatically. It can also run on its own with `node packages/risk/src/exact/lint-no-float.ts` from the repository root. The compiler is a development dependency; the rule is not exported by the risk package and does not enter the runtime bundle.
