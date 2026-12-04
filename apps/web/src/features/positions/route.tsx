/**
 * S19 Positions. Registers by folder (src/app/registry.ts).
 *
 * The close source follows the data source: development builds close against the local data set,
 * release builds against the device's RPC pair and the connected wallet. `import.meta.env.DEV` is a
 * build-time constant, so a release bundle never contains the local one.
 */
import { Positions } from "./Positions.tsx";
import type { LoadPort } from "./Positions.tsx";

const loadPort: LoadPort = import.meta.env.DEV ? () => import("./fixturePort.ts") : () => import("./livePort.ts");

export const path = "/s/:multisig/positions";
export const title = "Positions";
export const nav = { order: 40 };
export const element = <Positions loadPort={loadPort} />;
