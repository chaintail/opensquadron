import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath } from "vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tokens } from "@opensquadron/ui-tokens";
import { tokensToThemeCss } from "./src/app/tokens.ts";
import { startupGateInputs } from "./src/app/startupGates.ts";

const SHELL_CSS = fileURLToPath(new URL("./src/app/shell.css", import.meta.url));
const OWNER_DECISIONS = fileURLToPath(new URL("../../docs/decisions/owner.json", import.meta.url));
const APP_ICON = fileURLToPath(new URL("../../packages/ui-tokens/brand/app-icon-512.png", import.meta.url));

/** Watching the same four files, including missing ones, refreshes dev
 * decisions on a change without importing proof documents as modules. */
function startupGates(): Plugin {
  const files: string[] = [];
  const gates = startupGateInputs(path => {
    const file = fileURLToPath(new URL("../../" + path, import.meta.url));
    files.push(normalizePath(file));
    try { return readFileSync(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  });
  return {
    name: "opensquadron:startup-gates",
    config: () => ({ define: { __OSQ_STARTUP_GATES__: JSON.stringify(gates) } }),
    configResolved(config) { config.configFileDependencies.push(...files); },
  };
}

/**
 * Appends the theme generated from @opensquadron/ui-tokens to the shell stylesheet before Tailwind
 * reads it, so a change to tokens.json reaches every screen with no edit in the web app.
 */
function designTokens(): Plugin {
  const css = tokensToThemeCss(tokens);
  return {
    name: "opensquadron:design-tokens",
    enforce: "pre",
    transform(code, id) {
      if (id.split("?")[0] !== SHELL_CSS) return null;
      return { code: `${code}\n${css.theme}\n${css.root}\n`, map: null };
    },
  };
}

/** Android application id: the owner's answer when given, otherwise the default. */
function androidAppId(): string {
  const doc = JSON.parse(readFileSync(OWNER_DECISIONS, "utf8")) as {
    decisions: { key: string; answered: boolean; answer: { androidApplicationId?: string } | null; default: { androidApplicationId?: string } }[];
  };
  const d = doc.decisions.find((x) => x.key === "appId");
  const id = (d?.answered ? d.answer?.androidApplicationId : undefined) ?? d?.default.androidApplicationId;
  if (!id || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(id)) throw new Error(`owner.json has no valid androidApplicationId: ${String(id)}`);
  return id;
}

/**
 * Writes /.well-known/assetlinks.json so https links to this host open the Android app.
 * Signing-certificate fingerprints come from ANDROID_CERT_SHA256 (SHA-256, colon-separated hex;
 * several separated by commas). Without one the file is not written, and links open in the browser.
 */
function assetLinks(): Plugin {
  return {
    name: "opensquadron:assetlinks",
    apply: "build",
    generateBundle() {
      const raw = process.env.ANDROID_CERT_SHA256 ?? "";
      const fingerprints = raw.split(/[\s,]+/).filter(Boolean).map((f) => f.toUpperCase());
      const bad = fingerprints.filter((f) => !/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(f));
      if (bad.length > 0) this.error(`ANDROID_CERT_SHA256 holds a value that is not a SHA-256 fingerprint: ${bad.join(", ")}`);
      if (fingerprints.length === 0) {
        this.info("assetlinks.json not written: ANDROID_CERT_SHA256 is empty");
        return;
      }
      const statement = [
        {
          relation: ["delegate_permission/common.handle_all_urls"],
          target: { namespace: "android_app", package_name: androidAppId(), sha256_cert_fingerprints: fingerprints },
        },
      ];
      this.emitFile({ type: "asset", fileName: ".well-known/assetlinks.json", source: `${JSON.stringify(statement, null, 2)}\n` });
    },
  };
}

/**
 * Writes /app-icon-512.png, the brand icon wallets show for this app: the Android app's wallet
 * identity names it relative to this host.
 */
function appIcon(): Plugin {
  return {
    name: "opensquadron:app-icon",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "app-icon-512.png", source: readFileSync(APP_ICON) });
    },
  };
}

export default defineConfig({
  plugins: [designTokens(), startupGates(), tailwindcss(), react(), assetLinks(), appIcon()],
  build: {
    target: "es2022",
    sourcemap: true,
  },
  server: {
    port: 5173,
    strictPort: false,
  },
  preview: {
    port: 4173,
  },
});
