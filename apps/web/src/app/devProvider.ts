/**
 * Development builds only. main.tsx loads this module behind `import.meta.env.DEV`, so a release
 * bundle never contains it or the local data set it serves.
 *
 * The development sign stack moves the offline squadron to the address its create key derives
 * (`features/sign/fixture/world.ts`) and answers the sign page from its own data source. Reads for
 * that address made outside the page, such as the shell header's squadron and member count line,
 * are answered from the same source, so the header names the squadron the proposal belongs to.
 * Every other read, and every address the stack does not hold, stays with the offline data set.
 */
import { createFixtureProvider, FixtureDataError } from "../data/fixture/index.ts";
import type { DataProvider } from "../data/api/index.ts";
import type { SignStack } from "../features/sign/stack.ts";

/** The development sign stack, loaded on first need after the browser runtime it requires. */
async function devSignStack(): Promise<SignStack> {
  const { loadSignStack } = await import("../features/sign/stack.ts");
  return loadSignStack(null);
}

export function createDevProvider(loadStack: () => Promise<SignStack> = devSignStack): DataProvider {
  const base = createFixtureProvider();
  return {
    async read(name, params, context) {
      try {
        return await base.read(name, params, context);
      } catch (e) {
        const multisig = (params as { multisig?: unknown }).multisig;
        if (!(e instanceof FixtureDataError) || e.code !== "NOT_FOUND" || typeof multisig !== "string") throw e;
        const stack = await loadStack();
        if (!stack.provider || stack.relocate?.to !== multisig) throw e;
        return stack.provider.read(name, params, context);
      }
    },
  };
}
