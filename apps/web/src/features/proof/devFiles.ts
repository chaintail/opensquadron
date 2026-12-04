/** Development builds only: source.ts loads this behind `import.meta.env.DEV`. */
import type { Loaders } from "./extract.ts";

export const localFiles = import.meta.glob("./fixture/*.json", { import: "default" }) as Loaders;
