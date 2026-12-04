/**
 * Development builds only. main.tsx loads this module behind `import.meta.env.DEV`, so a release
 * bundle never contains it or the local data set it serves.
 */
import { createFixtureProvider } from "../data/fixture/index.ts";
import type { DataProvider } from "../data/api/index.ts";

export function createDevProvider(): DataProvider {
  return createFixtureProvider();
}
