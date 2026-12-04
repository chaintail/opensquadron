import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Express, Router } from "express";
import type { CoreServices } from "./app.ts";

export interface RouteModule {
  router?: Router;
  default?: Router;
  createRouter?: (core: CoreServices) => Router | Promise<Router>;
  /** Paths inside the router include their resource name, e.g. /market/prices. */
  mountPath?: string;
}

export async function mountRoutes(app: Express, directory: string, core: CoreServices): Promise<string[]> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const mounted: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (!entry.isDirectory()) continue;
    const path = join(directory, entry.name, "index.ts");
    try { if (!(await stat(path)).isFile()) continue; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const module = await import(pathToFileURL(path).href) as RouteModule;
    const router = module.createRouter ? await module.createRouter(core) : module.router ?? module.default;
    if (typeof router !== "function" || !Array.isArray(router.stack)) throw new Error(`Route ${entry.name} must export an Express router or createRouter(core).`);
    const mountPath = module.mountPath ?? "/v1";
    if (!mountPath.startsWith("/") || /[?*{}:]/.test(mountPath)) throw new Error(`Invalid mount path for route ${entry.name}.`);
    app.use(mountPath, router);
    mounted.push(entry.name);
  }
  return mounted;
}
