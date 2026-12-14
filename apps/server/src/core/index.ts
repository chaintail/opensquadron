import { createServer } from "node:http";
import { createApp } from "./app.ts";
import type { AppOptions } from "./app.ts";
import { loadConfig } from "./config.ts";
import type { ServerConfig } from "./config.ts";
import { startFailureLine } from "./start-failure.ts";

export { createApp } from "./app.ts";
export type { AppOptions, CoreServices } from "./app.ts";
export type { McpHostOptions } from "./mcp.ts";
export { createSafeAccountReader, loadConfig, parseVaultIndexes, publicEndpointOrigin, resolveSecondaryRpcUrl } from "./config.ts";
export type { ServerConfig } from "./config.ts";
export { HttpError } from "./errors.ts";
export { sessionFrom } from "./auth.ts";

export async function startServer(config: ServerConfig = loadConfig(), options: AppOptions & { socketPath?: string } = {}) {
  const runtime = await createApp(config, options);
  const server = createServer(runtime.app);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const listening = () => { server.off("error", reject); resolve(); };
      if (options.socketPath) server.listen(options.socketPath, listening);
      else server.listen(config.port, config.host, listening);
    });
    runtime.start();
  } catch (error) {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await runtime.close(); throw error;
  }
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const timeout = setTimeout(() => server.closeAllConnections(), 5_000);
    timeout.unref();
    try {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      clearTimeout(timeout);
      await runtime.close();
    }
  })();
  return { ...runtime, server, close };
}

if (import.meta.main) {
  // No top-level await here: route modules import this file, and a route loaded while this
  // module still waits at the top level would wait for it in turn, so start-up never settles.
  startServer().then((runtime) => {
    console.info("OpenSquadron server listening.");
    const shutdown = () => { void runtime.close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }, (error: unknown) => {
    // Configuration and provider errors can include credentials. Do not print their message or stack:
    // only the class name and a short identifier code (see start-failure.ts).
    console.error(startFailureLine(error));
    process.exitCode = 1;
  });
}
