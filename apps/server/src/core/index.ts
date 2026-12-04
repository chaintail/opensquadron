import { createServer } from "node:http";
import { createApp } from "./app.ts";
import type { AppOptions } from "./app.ts";
import { loadConfig } from "./config.ts";
import type { ServerConfig } from "./config.ts";

export { createApp } from "./app.ts";
export type { AppOptions, CoreServices } from "./app.ts";
export { loadConfig } from "./config.ts";
export type { ServerConfig } from "./config.ts";
export { HttpError } from "./errors.ts";
export { sessionFrom } from "./auth.ts";

export async function startServer(config: ServerConfig = loadConfig(), options: AppOptions = {}) {
  const runtime = await createApp(config, options);
  const server = createServer(runtime.app);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => { server.off("error", reject); resolve(); });
    });
  } catch (error) { runtime.close(); throw error; }
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => server.closeAllConnections(), 5_000);
    timeout.unref();
    server.close((error) => {
      clearTimeout(timeout);
      runtime.close();
      if (error) reject(error); else resolve();
    });
  });
  return { ...runtime, server, close };
}

if (import.meta.main) {
  try {
    const runtime = await startServer();
    console.info("OpenSquadron server listening.");
    const shutdown = () => { void runtime.close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch {
    // Configuration and provider errors can include credentials. Do not print their values or stack.
    console.error("OpenSquadron server failed to start. Check configuration, database permissions and port allocation.");
    process.exitCode = 1;
  }
}
