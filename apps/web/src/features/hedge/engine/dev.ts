/** Development only. The isolated browser harness can install a chain backed by the
 * venue package's recorded Solana accounts. This module never enters a release build. */
import { createFixtureEngine as local } from "./fixture.ts";
export let createFixtureEngine = local;
export function selectFixtureEngine(factory: typeof local) { createFixtureEngine = factory; }
