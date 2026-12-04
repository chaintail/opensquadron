/**
 * @opensquadron/ui-tokens: the one token file behind the web, Android and iOS themes.
 *
 * tokens.json is the source; generators write CSS variables, Kotlin and Swift constants from it.
 * Other packages import this package by name, never by deep path.
 */
import tokens from "../tokens.json" with { type: "json" };

export type Tokens = typeof tokens;
export { tokens };
