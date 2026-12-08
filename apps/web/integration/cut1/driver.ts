/**
 * Cut 1 web integration Playwright driver against a deployed OpenSquadron site.
 *
 * Modes:
 * - `--mode read`: opens the deployed site with Cloudflare Access headers (same-origin only),
 *   connects a throwaway in-memory non-member wallet, selects the rehearsal squadron, walks every
 *   read-only Cut 1 screen (S03, S05, S12, S06, S09/S10, S19, S20), and asserts what the site
 *   shows against direct two-endpoint chain reads.
 * - `--mode dry`: connects Member 1's real public key behind a dry-run signer stub that ALWAYS
 *   REFUSES to sign; runs up to each wallet request, decodes the exact wire message with
 *   `@opensquadron/txcheck` + `@opensquadron/decode` + `@opensquadron/venue-jupiter`, verifies it
 *   against the planned action, then stops without signing or sending anything.
 * - `--mode live`: full real-funds rehearsal pass (default 2 consecutive runs: open -> 2 approvals
 *   -> time lock -> execute -> keeper fill -> position shown -> close by the same path). Requires
 *   `--i-understand-real-funds`, explicit spend caps, a fresh or resumable `--journal`, and key
 *   file paths in the environment.
 *
 * Security invariants:
 * - Cloudflare Access headers are injected ONLY on same-origin requests to `baseOrigin`.
 * - Playwright trace capture is disabled so request headers are never persisted in trace archives.
 * - Private keys (live mode only) remain strictly in Node and are never passed into browser code.
 * - All logs, reports, and journals are redacted before output or persistence.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { chromium } from "@playwright/test";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import type { Address, DecodedAction, Exact, Sig, U64 } from "@opensquadron/contracts";
import { compare, divide, fromRaw } from "@opensquadron/risk";
import { loadProposals, loadSquadron } from "@opensquadron/squads";
import { decodeTransactionAccount, parseTransaction } from "@opensquadron/txcheck";
import { createDecoderRegistry, decodeStoredMessage } from "@opensquadron/decode";
import { decode as decodeJupiter, JUPITER_PROGRAM_ID } from "@opensquadron/venue-jupiter";
import {
  assertNoForeignInFlightProposals,
  assertPreflightBalances,
  assertRehearsalSnapshot,
  assertRunSpendWithinCaps,
  formatLamportsToSol,
  formatRawUsdc,
} from "./caps.ts";
import {
  captureKeeperBaseline,
  createCut1EndpointPair,
  createCut1Rpc,
  createResumeChainClient,
  readChainGroundTruth,
  readVerifiedBalances,
  readVerifiedTransactionAccount,
  reconcileStepOnResume,
  runLivePostflight,
  runLivePreflight,
  waitForKeeperSettlement,
} from "./chain.ts";
import type { ChainGroundTruth, ResumeChainClient } from "./chain.ts";
import {
  ConfigError,
  DEFAULT_RPC_SECONDARY,
  extractRpcMethods,
  parseArgs,
  redactDeep,
  redactText,
  secretStringsFrom,
  shouldAttachAccessHeaders,
  stringifyJsonReport,
} from "./config.ts";
import type { DriverConfig } from "./config.ts";
import { createdSquadronBook, LIST_CHECK_BOOK_KEY, summarizeRpcExchange } from "./list-check.ts";
import type { RpcReadRecord } from "./list-check.ts";
import {
  checkNetSolExposure,
  compareS19Accounts,
  NET_SOL_TOLERANCE,
  s19RowTestId,
  withOracleStaleRetry,
} from "./read-checks.ts";
import {
  collectSignatures,
  CYCLE_STEP_NAMES,
  ensureRunRecord,
  openOrCreateJournal,
  ownedProposalIndexes,
  planStepResume,
  recordStepBeforeSign,
  recordStepConfirmed,
  recordStepFailed,
  recordStepSigned,
  saveJournalAtomic,
  stepKey,
  supersedeFailedSignature,
} from "./journal.ts";
import type { CycleStepName, IntegrationJournal, JournalRunRecord } from "./journal.ts";
import {
  attachGuardedWalletToPage,
  createGuardedWalletController,
  jupiterSolShortPositionPda,
  loadKeypairFromFile,
  WalletGuardRefusalError,
} from "./wallet-guard.ts";
import type {
  ExpectedWalletAction,
  GuardedWalletHandle,
  RecordedWalletRequest,
  WalletBehavior,
} from "./wallet-guard.ts";
import { runCreateDryMode, runCreateLiveMode } from "./create/walk.ts";

export interface SiteDefect {
  readonly screen: string;
  readonly kind: "http" | "network" | "console" | "pageerror" | "mismatch" | "ui";
  readonly request?: string;
  readonly message: string;
}

export interface StepOutcome {
  readonly name: string;
  readonly status: "PASS" | "FAIL" | "SKIP";
  readonly detail: string;
  readonly observed?: Record<string, unknown>;
}

export interface RpcScreenStats {
  readonly httpRequests: number;
  readonly rpcCalls: number;
  readonly byMethod: Readonly<Record<string, number>>;
}

export interface RpcProxyStats {
  readonly totalHttpRequests: number;
  readonly totalRpcCalls: number;
  readonly proxyLimits: {
    readonly coreHttpMaxPerWindow: number;
    readonly proxyReadMaxPerWindow: number;
    readonly proxySendMaxPerWindow: number;
    readonly windowMs: number;
  };
  readonly byMethod: Readonly<Record<string, number>>;
  readonly byScreen: Readonly<Record<string, RpcScreenStats>>;
}

export interface DriverReport {
  readonly format: "opensquadron-web-int-report-v1";
  readonly mode: DriverConfig["mode"];
  readonly status: "PASS" | "FAIL";
  readonly baseUrl: string;
  readonly multisig: Address;
  readonly run: number;
  readonly stepsPassed: number;
  readonly stepsTotal: number;
  readonly signatures: readonly {
    readonly step: string;
    readonly proposalIndex?: U64;
    readonly signature: Sig;
    readonly slot?: number;
    readonly signer?: Address;
  }[];
  readonly chain?: Record<string, unknown>;
  readonly site?: Record<string, unknown>;
  readonly comparisons?: Record<string, unknown>;
  readonly rpcProxyStats?: RpcProxyStats;
  readonly walletRequests: readonly RecordedWalletRequest[];
  readonly sendTransactionRequests: readonly string[];
  readonly steps: readonly StepOutcome[];
  readonly defects: readonly SiteDefect[];
  readonly screenshots: readonly string[];
  readonly startedAt: string;
  readonly finishedAt: string;
}

/**
 * Wait timeout for the sign sheet result (`s11-result`) and create confirmation.
 * Strictly longer than the sign engine's two-endpoint expiry/confirmation ceiling
 * (120 s confirmation cap + up to 16 s final two-endpoint expiry/history check = 136 s).
 */
export const SHEET_RESULT_TIMEOUT_MS = 150_000;

/** Extracts `(blockhash, lastValidBlockHeight)` entries from a single or batched JSON-RPC response body. */
export function extractBlockhashHeightsFromResponse(bodyText: string): Array<{ blockhash: string; lastValidBlockHeight: number }> {
  if (!bodyText.includes("lastValidBlockHeight")) return [];
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const out: Array<{ blockhash: string; lastValidBlockHeight: number }> = [];
    for (const item of items) {
      const val = (item as { result?: { value?: { blockhash?: unknown; lastValidBlockHeight?: unknown } } } | null)?.result?.value;
      if (
        val &&
        typeof val.blockhash === "string" &&
        typeof val.lastValidBlockHeight === "number" &&
        Number.isSafeInteger(val.lastValidBlockHeight) &&
        val.lastValidBlockHeight >= 0
      ) {
        out.push({ blockhash: val.blockhash, lastValidBlockHeight: val.lastValidBlockHeight });
      }
    }
    return out;
  } catch {
    return [];
  }
}

interface PageSession {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly wallet: GuardedWalletHandle;
  setScreen(name: string): void;
  rpcProxyStats(): RpcProxyStats;
  lastValidBlockHeightFor(blockhash: string): number | undefined;
  close(): Promise<void>;
}

function logLine(msg: string, secrets: readonly string[]): void {
  const safe = redactText(msg, secrets);
  console.log(`[${new Date().toISOString()}] ${safe}`);
}

function normalizeSpace(text: string | null | undefined): string {
  return (text ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

function parseDisplayedNumber(text: string): string | null {
  const m = normalizeSpace(text).match(/[0-9]+(?:\.[0-9]+)?/);
  return m ? m[0] : null;
}

/** Formats exact decimal string truncated toward zero to `places` decimals (matching S06 Assets). */
function truncateExact(value: Exact, places: number): string {
  const neg = value.startsWith("-");
  const body = neg ? value.slice(1) : value;
  const [w = "0", f = ""] = body.split(".");
  if (places <= 0) return `${neg ? "-" : ""}${w}`;
  const frac = f.slice(0, places).padEnd(places, "0");
  return `${neg ? "-" : ""}${w}.${frac}`;
}

/**
 * Every `s19-row-*` test id in the loaded S19 view, skipping the inert loading skeleton (`.s19-skel`).
 * Works for both layouts (`tr` rows on wide screens, `article` cards on narrow ones); sub-element ids
 * such as `s19-row-<account>-owner` are dropped later by `compareS19Accounts`.
 */
async function readS19RowTestIds(page: Page): Promise<string[]> {
  return page
    .locator('[data-testid="s19"]:not([aria-busy="true"]) [data-testid^="s19-row-"]')
    .evaluateAll((els) =>
      els.filter((el) => el.closest(".s19-skel") === null).map((el) => el.getAttribute("data-testid") ?? ""),
    );
}

/** Creates an isolated browser context with same-origin Access headers, NO tracing, and defect observers. */
async function createSession(
  browser: Browser,
  config: DriverConfig,
  behavior: WalletBehavior,
  walletName: string,
  defects: SiteDefect[],
  sendTxRequests: string[],
  secrets: readonly string[],
): Promise<PageSession> {
  // Tracing is intentionally never started on this context so Access headers are never persisted.
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
  });

  let currentScreen = "boot";
  const blockhashHeights = new Map<string, number>();
  const proxyPath = `${config.baseOrigin}/v1/rpc`;
  let totalHttpRequests = 0;
  let totalRpcCalls = 0;
  const totalByMethod: Record<string, number> = {};
  const byScreen = new Map<string, { httpRequests: number; rpcCalls: number; byMethod: Record<string, number> }>();
  const recordProxyRequest = (postData: string | null) => {
    const methods = extractRpcMethods(postData);
    totalHttpRequests += 1;
    totalRpcCalls += methods.length;
    let bucket = byScreen.get(currentScreen);
    if (!bucket) {
      bucket = { httpRequests: 0, rpcCalls: 0, byMethod: {} };
      byScreen.set(currentScreen, bucket);
    }
    bucket.httpRequests += 1;
    bucket.rpcCalls += methods.length;
    for (const m of methods) {
      totalByMethod[m] = (totalByMethod[m] ?? 0) + 1;
      bucket.byMethod[m] = (bucket.byMethod[m] ?? 0) + 1;
    }
  };

  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = req.url();
    if (req.method() === "POST") {
      const post = req.postData();
      if (url === proxyPath || url.startsWith(`${proxyPath}?`)) {
        recordProxyRequest(post);
      }
      if (post && post.includes('"sendTransaction"')) {
        sendTxRequests.push(`${new Date().toISOString()} ${redactText(url, secrets)}`);
      }
    }
    if (config.accessHeaders && shouldAttachAccessHeaders(url, config.baseOrigin)) {
      const headers = {
        ...req.headers(),
        "cf-access-client-id": config.accessHeaders.clientId,
        "cf-access-client-secret": config.accessHeaders.clientSecret,
      };
      await route.continue({ headers });
      return;
    }
    await route.continue();
  });

  const page = await context.newPage();

  page.on("pageerror", (err) => {
    defects.push({
      screen: currentScreen,
      kind: "pageerror",
      message: redactText(err.message, secrets),
    });
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      defects.push({
        screen: currentScreen,
        kind: "console",
        message: redactText(msg.text(), secrets),
      });
    }
  });

  page.on("requestfailed", (req) => {
    const failure = req.failure()?.errorText ?? "request failed";
    if (/ERR_ABORTED/i.test(failure)) return;
    defects.push({
      screen: currentScreen,
      kind: "network",
      request: `${req.method()} ${redactText(req.url(), secrets)}`,
      message: redactText(failure, secrets),
    });
  });

  page.on("response", async (res) => {
    const status = res.status();
    const req = res.request();
    const url = redactText(req.url(), secrets);
    if (status >= 400) {
      let snippet = "";
      try {
        const text = await res.text();
        snippet = redactText(text.replace(/\s+/g, " ").trim().slice(0, 220), secrets);
      } catch {
        snippet = "";
      }
      defects.push({
        screen: currentScreen,
        kind: "http",
        request: `${req.method()} ${url}`,
        message: `HTTP ${status}${snippet ? `: ${snippet}` : ""}`,
      });
      return;
    }
    if (req.method() === "POST" && (url.includes("/v1/rpc") || url.includes("solana"))) {
      try {
        const text = await res.text();
        for (const entry of extractBlockhashHeightsFromResponse(text)) {
          blockhashHeights.set(entry.blockhash, entry.lastValidBlockHeight);
        }
        if (text.includes('"error"')) {
          const snippet = redactText(text.replace(/\s+/g, " ").trim().slice(0, 220), secrets);
          defects.push({
            screen: currentScreen,
            kind: "http",
            request: `POST ${url}`,
            message: `JSON-RPC error (HTTP ${status}): ${snippet}`,
          });
        }
      } catch {
        // ignore unreadable response bodies
      }
    } else if (req.method() === "POST") {
      try {
        const text = await res.text();
        for (const entry of extractBlockhashHeightsFromResponse(text)) {
          blockhashHeights.set(entry.blockhash, entry.lastValidBlockHeight);
        }
      } catch {
        // ignore unreadable response bodies
      }
    }
  });

  const wallet = createGuardedWalletController(behavior, walletName);
  await attachGuardedWalletToPage(page, wallet, { autoConnect: true });

  return {
    context,
    page,
    wallet,
    setScreen(name: string) {
      currentScreen = name;
    },
    rpcProxyStats(): RpcProxyStats {
      return {
        totalHttpRequests,
        totalRpcCalls,
        proxyLimits: {
          coreHttpMaxPerWindow: 120,
          proxyReadMaxPerWindow: 240,
          proxySendMaxPerWindow: 20,
          windowMs: 60_000,
        },
        byMethod: { ...totalByMethod },
        byScreen: Object.fromEntries(
          [...byScreen.entries()].map(([screen, b]) => [
            screen,
            { httpRequests: b.httpRequests, rpcCalls: b.rpcCalls, byMethod: { ...b.byMethod } },
          ]),
        ),
      };
    },
    lastValidBlockHeightFor(blockhash: string): number | undefined {
      return blockhashHeights.get(blockhash);
    },
    async close() {
      await context.close();
    },
  };
}

function hasCustomRpcConfig(config: DriverConfig): boolean {
  const defaultPrimary = `${config.baseOrigin}/v1/rpc`;
  return config.rpcPrimary !== defaultPrimary || config.rpcSecondary !== DEFAULT_RPC_SECONDARY;
}

/**
 * When custom RPC endpoints were explicitly passed on the CLI, configures them through the app's
 * own Connection Settings form (identity-button -> connection-row -> Save connection).
 */
async function applyConnectionSettingsInUi(page: Page, config: DriverConfig): Promise<void> {
  if (!hasCustomRpcConfig(config)) return;
  const idBtn = page.getByTestId("identity-button");
  await idBtn.waitFor({ state: "visible", timeout: config.stepTimeoutMs });
  await idBtn.click();
  const connRow = page.getByTestId("connection-row");
  await connRow.waitFor({ state: "visible", timeout: 10_000 });
  await connRow.click();
  const primaryInput = page.locator('label:has-text("Primary RPC endpoint") input');
  const secondaryInput = page.locator('label:has-text("Second RPC endpoint") input');
  await primaryInput.waitFor({ state: "visible", timeout: 10_000 });
  await primaryInput.fill(config.rpcPrimary);
  await secondaryInput.fill(config.rpcSecondary);
  await page.locator('button:has-text("Save connection")').click();
  await page.waitForTimeout(300);
}

/** Navigates via the shell's SPA nav link when available (preserving in-memory settings), else goto. */
async function navigateSpa(page: Page, baseUrl: string, pathname: string, timeoutMs: number): Promise<void> {
  const link = page.locator(`nav[aria-label="Main"] a[href="${pathname}"]`).first();
  if ((await link.count()) > 0 && (await link.isVisible())) {
    await link.click();
    return;
  }
  await page.goto(`${baseUrl}${pathname}`, { waitUntil: "domcontentloaded", timeout: timeoutMs });
}

async function takeShot(page: Page, outDir: string, name: string, screenshots: string[]): Promise<void> {
  const dir = join(outDir, "screenshots");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.png`);
  try {
    await page.screenshot({ path: file, fullPage: true, timeout: 15_000 });
    screenshots.push(file);
  } catch {
    // Non-fatal if page is transitioning.
  }
}

/** Presses and holds a HoldToConfirm button until it detaches or disables (always releasing mouse). */
async function holdConfirmButton(
  page: Page,
  testId: string,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const button = page.getByTestId(testId);
  await button.waitFor({ state: "visible", timeout: timeoutMs });
  const startWait = Date.now();
  while (await button.isDisabled()) {
    if (Date.now() - startWait > timeoutMs) {
      throw new Error(`Hold button ${testId} remained disabled after ${timeoutMs}ms`);
    }
    await page.waitForTimeout(200);
  }
  const box = await button.boundingBox();
  if (!box) throw new Error(`Hold button ${testId} has no bounding box`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const count = await button.count();
      if (count === 0) break;
      const disabled = await button.isDisabled().catch(() => true);
      if (disabled) break;
      await page.waitForTimeout(100);
    }
  } finally {
    await page.mouse.up();
  }
}

/** Waits until a selector leaves skeleton state or errors. */
async function waitForSelectorOrError(
  page: Page,
  readySelector: string,
  errorSelectors: readonly string[],
  timeoutMs: number,
): Promise<{ ready: boolean; errorTestId?: string; errorText?: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await page.locator(readySelector).count()) > 0) {
      return { ready: true };
    }
    for (const errSel of errorSelectors) {
      const loc = page.locator(errSel);
      if ((await loc.count()) > 0) {
        const text = normalizeSpace(await loc.first().textContent());
        return { ready: false, errorTestId: errSel, errorText: text };
      }
    }
    await page.waitForTimeout(250);
  }
  return { ready: false, errorText: `Timed out after ${timeoutMs}ms waiting for ${readySelector}` };
}

function summarizeChainTruth(truth: ChainGroundTruth): Record<string, unknown> {
  const voters = truth.snapshot.members.filter((m) => m.vote).length;
  return {
    endpoints: truth.endpoints,
    multisig: truth.snapshot.multisig,
    vault: truth.vault,
    threshold: truth.snapshot.threshold,
    voters,
    memberCount: truth.snapshot.members.length,
    timeLockSec: truth.snapshot.timeLockSec,
    transactionIndex: truth.snapshot.transactionIndex,
    staleTransactionIndex: truth.snapshot.staleTransactionIndex,
    vaultLamports: truth.balances.vaultLamports,
    vaultSol: formatLamportsToSol(truth.balances.vaultLamports),
    vaultUsdcRaw: truth.balances.vaultUsdcRaw,
    vaultUsdc: formatRawUsdc(truth.balances.vaultUsdcRaw),
    members: truth.snapshot.members.map((m) => ({
      key: m.key,
      initiate: m.initiate,
      vote: m.vote,
      execute: m.execute,
      kind: m.kind,
    })),
    proposalCount: truth.proposals.length,
    inFlightProposals: truth.proposals
      .filter((p) => !p.stale && (p.status === "draft" || p.status === "active" || p.status === "approved"))
      .map((p) => ({ index: p.index, status: p.status })),
    openPositions: truth.positions.map((p) => ({
      venue: p.venue,
      symbol: p.symbol,
      side: p.side,
      account: p.account,
      sizeBase: p.sizeBase,
      notionalUsd: p.notionalUsd,
    })),
    solMarkUsd: truth.solMarket.mark.value,
    plannedQuote: truth.plannedQuote
      ? {
          ratioPct: truth.plannedQuote.ratioPct,
          sizeSol: truth.plannedQuote.sizeSol,
          notionalUsd: truth.plannedQuote.notionalUsd,
          collateralUsd: truth.plannedQuote.collateralUsd,
          leverage: truth.plannedQuote.leverage,
          liquidationPrice: truth.plannedQuote.quote.liquidationPrice,
          limitPrice: truth.plannedQuote.quote.limitPrice,
          feeUsd: truth.plannedQuote.quote.feeUsd,
        }
      : null,
  };
}

// ---- READ MODE ----

async function runReadMode(
  browser: Browser,
  config: DriverConfig,
  secrets: readonly string[],
): Promise<DriverReport> {
  const startedAt = new Date().toISOString();
  const steps: StepOutcome[] = [];
  const defects: SiteDefect[] = [];
  const screenshots: string[] = [];
  const sendTxRequests: string[] = [];
  const siteObserved: Record<string, unknown> = {};
  const comparisons: Record<string, unknown> = {};

  const rpc = createCut1Rpc(config.rpcPrimary, config.rpcSecondary, config.accessHeaders, config.baseOrigin);
  let truth: ChainGroundTruth;

  // Step 1: direct chain ground truth
  try {
    logLine(`read: reading ground truth from ${config.rpcPrimary} and ${config.rpcSecondary}`, secrets);
    truth = await readChainGroundTruth(rpc, {
      multisig: config.multisig,
      member1: config.member1Pubkey,
      member2: config.member2Pubkey,
      ratioPct: config.ratioPct,
    });
    const voters = truth.snapshot.members.filter((m) => m.vote).length;
    steps.push({
      name: "chain.truth",
      status: "PASS",
      detail: `threshold=${truth.snapshot.threshold} of ${voters} members=${truth.snapshot.members.length} vaultSOL=${formatLamportsToSol(truth.balances.vaultLamports)} vaultUSDC=${formatRawUsdc(truth.balances.vaultUsdcRaw)} positions=${truth.positions.length} proposals=${truth.proposals.length}`,
    });
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    steps.push({ name: "chain.truth", status: "FAIL", detail: msg });
    return {
      format: "opensquadron-web-int-report-v1",
      mode: "read",
      status: "FAIL",
      baseUrl: config.baseUrl,
      multisig: config.multisig,
      run: 1,
      stepsPassed: 0,
      stepsTotal: 1,
      signatures: [],
      walletRequests: [],
      sendTransactionRequests: [],
      steps,
      defects,
      screenshots,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  const throwaway = Keypair.generate();
  const session = await createSession(
    browser,
    config,
    { kind: "non-member", publicKey: throwaway.publicKey.toBase58() },
    "Read-Only Throwaway",
    defects,
    sendTxRequests,
    secrets,
  );

  const { page } = session;
  const votersCount = truth.snapshot.members.filter((m) => m.vote).length;

  try {
    // Step 2: S03 Squadrons — select rehearsal squadron via Add -> Paste address
    session.setScreen("S03-squadrons");
    try {
      await page.goto(`${config.baseUrl}/squadrons`, { waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
      await page.getByTestId("s03").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      await applyConnectionSettingsInUi(page, config);
      await page.getByTestId("s03-add").click();
      await page.getByTestId("s03-add-sheet").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("s03-add-paste").click();
      await page.getByTestId("s03-input").fill(config.multisig);

      const previewWait = await waitForSelectorOrError(
        page,
        '[data-testid="s03-preview"]',
        ['[data-testid="s03-invalid"]'],
        config.stepTimeoutMs,
      );
      if (!previewWait.ready) {
        throw new Error(`Squadron preview failed: ${previewWait.errorText ?? "unknown"}`);
      }
      const previewText = normalizeSpace(await page.getByTestId("s03-preview").textContent());
      const expectedThreshMembers = `${truth.snapshot.threshold} of ${truth.snapshot.members.length}`;
      if (!previewText.includes(expectedThreshMembers) || !previewText.includes(`${truth.snapshot.members.length} members`)) {
        defects.push({
          screen: "S03-squadrons",
          kind: "mismatch",
          message: `Preview text "${previewText}" did not match chain "${expectedThreshMembers}" / "${truth.snapshot.members.length} members"`,
        });
      }
      await takeShot(page, config.outDir, "read-s03-preview", screenshots);
      const addBtn = page.getByTestId("s03-preview-add");
      if ((await addBtn.count()) > 0) {
        await addBtn.click();
      }
      const rowLink = page.locator(`[data-testid="s03-row-${config.multisig}"] a[href="/s/${config.multisig}"]`);
      await rowLink.waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      await takeShot(page, config.outDir, "read-s03-roster", screenshots);
      session.setScreen("S05-overview");
      await rowLink.click();
      siteObserved.s03 = { previewText };
      steps.push({ name: "s03.select", status: "PASS", detail: `Selected rehearsal squadron (${previewText})` });
    } catch (e) {
      const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
      defects.push({ screen: "S03-squadrons", kind: "ui", message: msg });
      await takeShot(page, config.outDir, "read-s03-error", screenshots);
      steps.push({ name: "s03.select", status: "FAIL", detail: msg });
    }

    // Step 3: S05 Overview
    session.setScreen("S05-overview");
    try {
      if (!page.url().endsWith(`/s/${config.multisig}`)) {
        await navigateSpa(page, config.baseUrl, `/s/${config.multisig}`, config.stepTimeoutMs);
        if (hasCustomRpcConfig(config) && !page.url().includes(`/s/${config.multisig}`)) {
          await applyConnectionSettingsInUi(page, config);
        }
      }
      await page.getByTestId("s05").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      const wait = await waitForSelectorOrError(
        page,
        "section.s05-hero:not(.is-skel)",
        [".s05-cover__error"],
        config.stepTimeoutMs,
      );
      if (!wait.ready) {
        throw new Error(`Overview did not finish loading: ${wait.errorText ?? "skeleton persisted"}`);
      }
      const navText = normalizeSpace(await page.getByTestId("s05-nav").textContent());
      const reservesText = normalizeSpace(await page.getByTestId("s05-metric-reserves").textContent());
      const netSolText = normalizeSpace(await page.getByTestId("s05-metric-net-sol").textContent());
      const thresholdText = normalizeSpace(await page.getByTestId("s05-metric-threshold").textContent());
      const expectedThreshold = `${truth.snapshot.threshold} of ${votersCount}`;
      const siteThresholdOk = thresholdText.includes(expectedThreshold);
      // Net exposure = vault SOL + signed SOL perp sizes (short negative), within NET_SOL_TOLERANCE.
      const netSol = checkNetSolExposure(netSolText, truth.vaultSolExact, truth.positions);
      const expectedSol4 = truncateExact(netSol.expected, 4);
      const siteSolNum = netSol.site;
      const siteSolOk = netSol.ok;

      siteObserved.s05 = { navText, reservesText, netSolText, thresholdText };
      comparisons.s05 = {
        expectedThreshold,
        siteThresholdOk,
        expectedSol4,
        expectedNetSol: netSol.expected,
        vaultSol: truth.vaultSolExact,
        solPerpSizes: truth.positions
          .filter((p) => p.symbol === "SOL")
          .map((p) => `${p.side === "short" ? "-" : "+"}${p.sizeBase}`),
        tolerance: NET_SOL_TOLERANCE,
        siteSolNum,
        siteSolOk,
      };
      if (!siteThresholdOk) {
        defects.push({
          screen: "S05-overview",
          kind: "mismatch",
          message: `Threshold "${thresholdText}" did not contain expected "${expectedThreshold}"`,
        });
      }
      if (!siteSolOk) {
        defects.push({
          screen: "S05-overview",
          kind: "mismatch",
          message: `Net SOL "${netSolText}" differed from chain vault SOL plus signed SOL perp sizes ${netSol.expected} by more than ${NET_SOL_TOLERANCE} SOL`,
        });
      }
      const siteReservesOk = BigInt(truth.balances.vaultUsdcRaw) === 0n || reservesText.includes("USDC");
      if (!siteReservesOk) {
        defects.push({
          screen: "S05-overview",
          kind: "mismatch",
          message: `Liquid reserves "${reservesText}" omitted vault USDC (${truth.vaultUsdcExact} USDC on chain)`,
        });
      }
      await takeShot(page, config.outDir, "read-s05-overview", screenshots);
      const ok = siteThresholdOk && siteSolOk && siteReservesOk;
      steps.push({
        name: "s05.overview",
        status: ok ? "PASS" : "FAIL",
        detail: `nav=${navText} reserves="${reservesText}" netSol="${netSolText}" threshold="${thresholdText}"`,
      });
    } catch (e) {
      const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
      defects.push({ screen: "S05-overview", kind: "ui", message: msg });
      await takeShot(page, config.outDir, "read-s05-error", screenshots);
      steps.push({ name: "s05.overview", status: "FAIL", detail: msg });
    }

    // Step 4: S12 Members
    session.setScreen("S12-members");
    try {
      await navigateSpa(page, config.baseUrl, `/s/${config.multisig}/members`, config.stepTimeoutMs);
      await page.getByTestId("s12").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      const wait = await waitForSelectorOrError(
        page,
        ".s12-grid:not(.is-skel)",
        ['[data-testid="s12-error"]'],
        config.stepTimeoutMs,
      );
      if (!wait.ready) throw new Error(`Members screen failed: ${wait.errorText ?? "skeleton persisted"}`);

      const thresholdVal = normalizeSpace(await page.getByTestId("s12-threshold").textContent());
      const timeLockVal = normalizeSpace(await page.getByTestId("s12-timelock").textContent());
      const configAuthVal = normalizeSpace(await page.getByTestId("s12-config-authority").textContent());
      const rentCollectorVal = normalizeSpace(await page.getByTestId("s12-rent-collector").textContent());

      const mismatches: string[] = [];
      const expectedThresh = `${truth.snapshot.threshold} of ${votersCount}`;
      if (!thresholdVal.includes(expectedThresh)) {
        mismatches.push(`threshold "${thresholdVal}" !== "${expectedThresh}"`);
      }
      if (!timeLockVal.includes(`${truth.snapshot.timeLockSec} s`)) {
        mismatches.push(`timelock "${timeLockVal}" !== "${truth.snapshot.timeLockSec} s"`);
      }
      const memberChecks: Record<string, unknown>[] = [];
      for (const m of truth.snapshot.members) {
        const row = page.getByTestId(`s12-member-${m.key}`);
        if ((await row.count()) === 0) {
          mismatches.push(`missing member ${m.key}`);
          continue;
        }
        const proposeOn = await page.getByTestId(`s12-member-${m.key}-propose`).getAttribute("data-on");
        const voteOn = await page.getByTestId(`s12-member-${m.key}-vote`).getAttribute("data-on");
        const execOn = await page.getByTestId(`s12-member-${m.key}-execute`).getAttribute("data-on");
        memberChecks.push({ key: m.key, proposeOn, voteOn, execOn });
        if (proposeOn !== String(m.initiate) || voteOn !== String(m.vote) || execOn !== String(m.execute)) {
          mismatches.push(
            `member ${m.key} perms site=(${proposeOn},${voteOn},${execOn}) chain=(${m.initiate},${m.vote},${m.execute})`,
          );
        }
      }
      siteObserved.s12 = { thresholdVal, timeLockVal, configAuthVal, rentCollectorVal, members: memberChecks };
      comparisons.s12 = { mismatches };
      for (const mm of mismatches) defects.push({ screen: "S12-members", kind: "mismatch", message: mm });
      await takeShot(page, config.outDir, "read-s12-members", screenshots);
      steps.push({
        name: "s12.members",
        status: mismatches.length === 0 ? "PASS" : "FAIL",
        detail:
          mismatches.length === 0
            ? `verified ${truth.snapshot.members.length} members, threshold "${expectedThresh}", timelock "${truth.snapshot.timeLockSec} s"`
            : `mismatches: ${mismatches.join("; ")}`,
      });
    } catch (e) {
      const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
      defects.push({ screen: "S12-members", kind: "ui", message: msg });
      await takeShot(page, config.outDir, "read-s12-error", screenshots);
      steps.push({ name: "s12.members", status: "FAIL", detail: msg });
    }

    // Step 5: S06 Assets
    session.setScreen("S06-assets");
    try {
      await navigateSpa(page, config.baseUrl, `/s/${config.multisig}/assets`, config.stepTimeoutMs);
      await page.getByTestId("s06").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      const wait = await waitForSelectorOrError(
        page,
        '[data-testid="s06-in-vaults"], [data-testid="s06-empty"]',
        ['[data-testid="s06-error"]'],
        config.stepTimeoutMs,
      );
      if (!wait.ready) throw new Error(`Assets screen failed: ${wait.errorText ?? "did not load"}`);

      const solRow = page.getByTestId("s06-row-SOL-amount");
      const usdcRow = page.getByTestId("s06-row-EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v-amount");
      const solSite = (await solRow.count()) > 0 ? normalizeSpace(await solRow.textContent()) : null;
      const usdcSite = (await usdcRow.count()) > 0 ? normalizeSpace(await usdcRow.textContent()) : null;
      const totalSite =
        (await page.getByTestId("s06-in-vaults-total").count()) > 0
          ? normalizeSpace(await page.getByTestId("s06-in-vaults-total").textContent())
          : null;

      const expectedSol4 = truncateExact(truth.vaultSolExact, 4);
      const expectedUsdc2 = truncateExact(truth.vaultUsdcExact, 2);
      const mismatches: string[] = [];
      if (!solSite || !solSite.includes(expectedSol4)) {
        mismatches.push(`SOL amount site="${String(solSite)}" chain="${expectedSol4} SOL"`);
      }
      if (!usdcSite || !usdcSite.includes(expectedUsdc2)) {
        mismatches.push(`USDC amount site="${String(usdcSite)}" chain="${expectedUsdc2} USDC"`);
      } else if (!usdcSite.includes("USDC")) {
        mismatches.push(`USDC balance "${usdcSite}" rendered raw mint label instead of "USDC"`);
      }
      siteObserved.s06 = { solSite, usdcSite, totalSite };
      comparisons.s06 = { expectedSol4, expectedUsdc2, mismatches };
      for (const mm of mismatches) defects.push({ screen: "S06-assets", kind: "mismatch", message: mm });
      await takeShot(page, config.outDir, "read-s06-assets", screenshots);
      steps.push({
        name: "s06.assets",
        status: mismatches.length === 0 ? "PASS" : "FAIL",
        detail:
          mismatches.length === 0
            ? `SOL="${solSite}" USDC="${usdcSite}" total="${String(totalSite)}"`
            : `mismatches: ${mismatches.join("; ")}`,
      });
    } catch (e) {
      const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
      defects.push({ screen: "S06-assets", kind: "ui", message: msg });
      await takeShot(page, config.outDir, "read-s06-error", screenshots);
      steps.push({ name: "s06.assets", status: "FAIL", detail: msg });
    }

    // Step 6: S09 Proposals & S10 Detail
    session.setScreen("S09-proposals");
    try {
      await navigateSpa(page, config.baseUrl, `/s/${config.multisig}/proposals`, config.stepTimeoutMs);
      await page.getByTestId("s09").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      const wait = await waitForSelectorOrError(
        page,
        '[data-testid="s09-tab-history-count"]',
        ['[data-testid="s09-error"]'],
        config.stepTimeoutMs,
      );
      if (!wait.ready) throw new Error(`Proposals screen failed: ${wait.errorText ?? "did not load"}`);

      // The tab counts carry their own test ids (s09-tab-<tab>-count); the tab text is kept for the report.
      const activeTabText = normalizeSpace(await page.getByTestId("s09-tab-active").textContent());
      const historyTabText = normalizeSpace(await page.getByTestId("s09-tab-history").textContent());
      const activeCount = Number(parseDisplayedNumber(normalizeSpace(await page.getByTestId("s09-tab-active-count").textContent())) ?? "NaN");
      const historyCount = Number(parseDisplayedNumber(normalizeSpace(await page.getByTestId("s09-tab-history-count").textContent())) ?? "NaN");
      const chainActive = truth.proposals.filter(
        (p) => !p.stale && (p.status === "draft" || p.status === "active" || p.status === "approved"),
      ).length;
      const chainHistory = truth.proposals.length - chainActive;

      let latestDetail: Record<string, unknown> | null = null;
      if (truth.proposals.length > 0) {
        const latestIdx = truth.proposals[0]!.index;
        await page.getByTestId("s09-tab-history").click();
        const stripLink = page.locator(`a.os-strip[href*="/proposals/${latestIdx}"]`).first();
        if ((await stripLink.count()) > 0) {
          await stripLink.click();
        }
        const detailWait = await waitForSelectorOrError(
          page,
          '[data-testid="s10-title"]',
          ['[data-testid="s10-error"]'],
          config.stepTimeoutMs,
        );
        if (detailWait.ready) {
          latestDetail = {
            index: latestIdx,
            title: normalizeSpace(await page.getByTestId("s10-title").textContent()),
            status:
              (await page.getByTestId("s10-status").count()) > 0
                ? normalizeSpace(await page.getByTestId("s10-status").textContent())
                : null,
          };
          if (latestDetail.index === "3") {
            const amountEl = page.getByTestId("s10-amount");
            latestDetail.amount = (await amountEl.count()) > 0 ? normalizeSpace(await amountEl.textContent()) : null;
          }
        } else {
          defects.push({
            screen: "S10-proposal-detail",
            kind: "ui",
            message: `Proposal #${latestIdx} detail failed: ${detailWait.errorText ?? "unknown"}`,
          });
        }
      }

      const mismatches: string[] = [];
      if (activeCount !== chainActive) mismatches.push(`active proposals site=${activeCount} chain=${chainActive}`);
      if (historyCount !== chainHistory) mismatches.push(`history proposals site=${historyCount} chain=${chainHistory}`);
      if (latestDetail && latestDetail.index === "3" && String(latestDetail.title).toLowerCase().includes("unknown")) {
        mismatches.push(`proposal #3 decoded as "${String(latestDetail.title)}" instead of a verified swap`);
      }
      siteObserved.s09 = { activeCount, historyCount, latestDetail };
      comparisons.s09 = { chainActive, chainHistory, mismatches };
      for (const mm of mismatches) defects.push({ screen: "S09-proposals", kind: "mismatch", message: mm });
      await takeShot(page, config.outDir, "read-s09-proposals", screenshots);
      steps.push({
        name: "s09.proposals",
        status: mismatches.length === 0 ? "PASS" : "FAIL",
        detail: `active=${activeCount}/${chainActive} history=${historyCount}/${chainHistory}${latestDetail ? ` latest=#${String(latestDetail.index)}` : ""}`,
      });
    } catch (e) {
      const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
      defects.push({ screen: "S09-proposals", kind: "ui", message: msg });
      await takeShot(page, config.outDir, "read-s09-error", screenshots);
      steps.push({ name: "s09.proposals", status: "FAIL", detail: msg });
    }

    // Step 7: S19 Positions
    session.setScreen("S19-positions");
    try {
      await navigateSpa(page, config.baseUrl, `/s/${config.multisig}/positions`, config.stepTimeoutMs);
      await page.getByTestId("s19").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      const wait = await waitForSelectorOrError(
        page,
        '[data-testid="s19"]:not([aria-busy="true"]) [data-testid="s19-empty"], [data-testid="s19"]:not([aria-busy="true"]) section[data-testid^="s19-venue-"] [data-testid^="s19-row-"]',
        ['[data-testid="s19-error"]'],
        config.stepTimeoutMs,
      );
      if (!wait.ready) throw new Error(`Positions screen failed: ${wait.errorText ?? "did not load"}`);

      const emptyVisible = (await page.getByTestId("s19-empty").count()) > 0;
      const rowTestIds = emptyVisible ? [] : await readS19RowTestIds(page);
      const accounts = compareS19Accounts(rowTestIds, truth.positions.map((p) => p.account));
      const rowCount = accounts.siteAccounts.length;
      const mismatches: string[] = [...accounts.mismatches];
      if (truth.positions.length === 0 && !emptyVisible) {
        mismatches.push(`chain has 0 open positions but site did not show s19-empty (rows=${rowCount})`);
      }
      siteObserved.s19 = { emptyVisible, rowCount, siteAccounts: accounts.siteAccounts };
      comparisons.s19 = {
        chainPositions: truth.positions.length,
        chainAccounts: accounts.chainAccounts,
        missing: accounts.missing,
        extra: accounts.extra,
        duplicated: accounts.duplicated,
        mismatches,
      };
      for (const mm of mismatches) defects.push({ screen: "S19-positions", kind: "mismatch", message: mm });
      await takeShot(page, config.outDir, "read-s19-positions", screenshots);
      steps.push({
        name: "s19.positions",
        status: mismatches.length === 0 ? "PASS" : "FAIL",
        detail: `siteRows=${rowCount} empty=${emptyVisible} chainPositions=${truth.positions.length} missing=[${accounts.missing.join(",")}] extra=[${accounts.extra.join(",")}]`,
      });
    } catch (e) {
      const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
      defects.push({ screen: "S19-positions", kind: "ui", message: msg });
      await takeShot(page, config.outDir, "read-s19-error", screenshots);
      steps.push({ name: "s19.positions", status: "FAIL", detail: msg });
    }

    // Step 8: S20 Hedge planner
    session.setScreen("S20-hedge");
    try {
      await navigateSpa(page, config.baseUrl, `/s/${config.multisig}/hedge`, config.stepTimeoutMs);
      await page.getByTestId("s20").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      const wait = await waitForSelectorOrError(
        page,
        '[data-testid="s20-venue-jupiter-status"]',
        ['[data-testid="s20-error"]', '[data-testid="s20-quote-error"]'],
        config.stepTimeoutMs,
      );
      if (!wait.ready) throw new Error(`Hedge planner failed: ${wait.errorText ?? "did not load"}`);

      // Wait for Jupiter quote liquidation figure (with a "$" price, not "—") or quote error.
      const liqWait = await waitForSelectorOrError(
        page,
        '[data-testid="s20-result-liquidation"] > span:not(.s20-sk):has-text("$")',
        ['[data-testid="s20-quote-error"]'],
        config.stepTimeoutMs,
      );

      const exposureText = normalizeSpace(await page.getByTestId("s20-exposure").textContent());
      const jupStatus = normalizeSpace(await page.getByTestId("s20-venue-jupiter-status").textContent());
      const notionalText = normalizeSpace(await page.getByTestId("s20-result-notional").textContent());
      const collateralText = normalizeSpace(await page.getByTestId("s20-result-collateral").textContent());
      const leverageText = normalizeSpace(await page.getByTestId("s20-result-leverage").textContent());
      const liquidationText = normalizeSpace(await page.getByTestId("s20-result-liquidation").textContent());
      const carryText = normalizeSpace(await page.getByTestId("s20-result-carry").textContent());
      const remainingText = normalizeSpace(await page.getByTestId("s20-result-remaining").textContent());
      const watchVisible = (await page.getByTestId("s20-watch").count()) > 0;
      const createVisible = (await page.getByTestId("s20-create").count()) > 0;
      const quoteErrorVisible = (await page.getByTestId("s20-quote-error").count()) > 0;

      const mismatches: string[] = [];
      if (!liqWait.ready || quoteErrorVisible) {
        mismatches.push(`Jupiter quote failed: ${liqWait.errorText ?? "s20-quote-error visible"}`);
      }
      if (jupStatus !== "Ready") {
        mismatches.push(`Jupiter venue status="${jupStatus}", expected "Ready"`);
      }
      const expectedSol4Rounded = divide(truth.vaultSolExact, "1", { places: 4, rounding: "halfEven" });
      if (!exposureText.includes(expectedSol4Rounded)) {
        mismatches.push(`SOL held "${exposureText}" did not match chain ${expectedSol4Rounded}`);
      }
      if (!watchVisible || createVisible) {
        mismatches.push(`Non-member wallet expected s20-watch without s20-create (watch=${watchVisible}, create=${createVisible})`);
      }
      if (truth.plannedQuote) {
        const siteNotional = parseDisplayedNumber(notionalText);
        const siteCollateral = parseDisplayedNumber(collateralText);
        if (!siteNotional || Math.abs(Number(siteNotional) - Number(truth.plannedQuote.notionalUsd)) > 2.0) {
          mismatches.push(`notional site="${notionalText}" chain="${truth.plannedQuote.notionalUsd}"`);
        }
        if (!siteCollateral || Math.abs(Number(siteCollateral) - Number(truth.plannedQuote.collateralUsd)) > 1.0) {
          mismatches.push(`collateral site="${collateralText}" chain="${truth.plannedQuote.collateralUsd}"`);
        }
      }
      siteObserved.s20 = {
        exposureText,
        jupStatus,
        notionalText,
        collateralText,
        leverageText,
        liquidationText,
        carryText,
        remainingText,
        watchVisible,
        createVisible,
      };
      comparisons.s20 = {
        expectedSol4: expectedSol4Rounded,
        chainPlanned: truth.plannedQuote
          ? {
              sizeSol: truth.plannedQuote.sizeSol,
              notionalUsd: truth.plannedQuote.notionalUsd,
              collateralUsd: truth.plannedQuote.collateralUsd,
              liquidationPrice: truth.plannedQuote.quote.liquidationPrice,
            }
          : null,
        mismatches,
      };
      for (const mm of mismatches) defects.push({ screen: "S20-hedge", kind: "mismatch", message: mm });
      await takeShot(page, config.outDir, "read-s20-hedge", screenshots);
      steps.push({
        name: "s20.hedge",
        status: mismatches.length === 0 ? "PASS" : "FAIL",
        detail:
          mismatches.length === 0
            ? `jup=${jupStatus} notional=${notionalText} collateral=${collateralText} liq=${liquidationText} nonMemberBlocked=true`
            : `mismatches: ${mismatches.join("; ")}`,
      });
    } catch (e) {
      const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
      defects.push({ screen: "S20-hedge", kind: "ui", message: msg });
      await takeShot(page, config.outDir, "read-s20-error", screenshots);
      steps.push({ name: "s20.hedge", status: "FAIL", detail: msg });
    }
  } finally {
    await session.close();
  }

  if (sendTxRequests.length > 0) {
    defects.push({
      screen: "read-mode",
      kind: "ui",
      message: `Unexpected sendTransaction RPC request(s) during read mode: ${sendTxRequests.length}`,
    });
  }

  const rpcProxyStats = session.rpcProxyStats();
  logLine(
    `read: /v1/rpc total=${rpcProxyStats.totalHttpRequests} http (${rpcProxyStats.totalRpcCalls} rpc) methods=${JSON.stringify(rpcProxyStats.byMethod)} byScreen=${JSON.stringify(Object.fromEntries(Object.entries(rpcProxyStats.byScreen).map(([k, v]) => [k, v.httpRequests])))}`,
    secrets,
  );

  const stepsPassed = steps.filter((s) => s.status === "PASS").length;
  const allStepsPassed = stepsPassed === steps.length && sendTxRequests.length === 0 && session.wallet.requests.length === 0;

  return {
    format: "opensquadron-web-int-report-v1",
    mode: "read",
    status: allStepsPassed ? "PASS" : "FAIL",
    baseUrl: config.baseUrl,
    multisig: config.multisig,
    run: 1,
    stepsPassed,
    stepsTotal: steps.length,
    signatures: [],
    chain: summarizeChainTruth(truth),
    site: siteObserved,
    comparisons,
    rpcProxyStats,
    walletRequests: session.wallet.requests,
    sendTransactionRequests: sendTxRequests,
    steps,
    defects,
    screenshots,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

// ---- DRY MODE ----

async function runDryMode(
  browser: Browser,
  config: DriverConfig,
  secrets: readonly string[],
): Promise<DriverReport> {
  const startedAt = new Date().toISOString();
  const steps: StepOutcome[] = [];
  const defects: SiteDefect[] = [];
  const screenshots: string[] = [];
  const sendTxRequests: string[] = [];
  const siteObserved: Record<string, unknown> = {};

  const rpc = createCut1Rpc(config.rpcPrimary, config.rpcSecondary, config.accessHeaders, config.baseOrigin);
  let truth: ChainGroundTruth;

  // Step 1: Pre-flight chain check (read-only; a stale oracle is re-read, bounded)
  try {
    truth = await withOracleStaleRetry(
      () =>
        readChainGroundTruth(rpc, {
          multisig: config.multisig,
          member1: config.member1Pubkey,
          member2: config.member2Pubkey,
          ratioPct: config.ratioPct,
        }),
      { onRetry: (attempt, e) => logLine(`dry.preflight: attempt ${attempt} read a stale oracle (${e instanceof Error ? e.message : String(e)}); re-reading in 5 s`, secrets) },
    );
    assertRehearsalSnapshot(truth.snapshot, {
      multisig: config.multisig,
      member1: config.member1Pubkey,
      member2: config.member2Pubkey,
    });
    assertPreflightBalances(truth.balances, { skipVaultUsdcMin: truth.positions.length > 0 });
    steps.push({
      name: "dry.preflight",
      status: "PASS",
      detail: `nextIndex=#${(BigInt(truth.snapshot.transactionIndex) + 1n).toString()} vaultSOL=${formatLamportsToSol(truth.balances.vaultLamports)} vaultUSDC=${formatRawUsdc(truth.balances.vaultUsdcRaw)}`,
    });
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    steps.push({ name: "dry.preflight", status: "FAIL", detail: msg });
    return {
      format: "opensquadron-web-int-report-v1",
      mode: "dry",
      status: "FAIL",
      baseUrl: config.baseUrl,
      multisig: config.multisig,
      run: 1,
      stepsPassed: 0,
      stepsTotal: 1,
      signatures: [],
      walletRequests: [],
      sendTransactionRequests: [],
      steps,
      defects,
      screenshots,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  const nextIndex: U64 = (BigInt(truth.snapshot.transactionIndex) + 1n).toString();
  const expectedPositionPda = jupiterSolShortPositionPda(truth.vault);

  const session = await createSession(
    browser,
    config,
    { kind: "dry-refuse", publicKey: config.member1Pubkey },
    "Rehearsal Member 1 (Dry Stub)",
    defects,
    sendTxRequests,
    secrets,
  );
  const { page, wallet } = session;

  try {
    // Step 2: Open S20 Hedge planner with Member 1 pubkey & wait for quote + enabled Create button
    session.setScreen("S20-hedge-dry");
    await page.goto(`${config.baseUrl}/s/${config.multisig}/hedge`, { waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
    await page.getByTestId("s20").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
    await applyConnectionSettingsInUi(page, config);

    const createReady = await waitForSelectorOrError(
      page,
      '[data-testid="s20-create"]:not([disabled])',
      ['[data-testid="s20-error"]', '[data-testid="s20-quote-error"]', '[data-testid="s20-watch"]'],
      config.stepTimeoutMs,
    );
    if (!createReady.ready) {
      throw new Error(`Create proposal button did not enable: ${createReady.errorText ?? "disabled"}`);
    }

    const notionalText = normalizeSpace(await page.getByTestId("s20-result-notional").textContent());
    const collateralText = normalizeSpace(await page.getByTestId("s20-result-collateral").textContent());
    const liquidationText = normalizeSpace(await page.getByTestId("s20-result-liquidation").textContent());
    siteObserved.s20BeforeCreate = { notionalText, collateralText, liquidationText };
    await takeShot(page, config.outDir, "dry-s20-ready", screenshots);
    steps.push({
      name: "dry.s20.quote",
      status: "PASS",
      detail: `Create enabled for Member 1: notional=${notionalText} collateral=${collateralText} liq=${liquidationText}`,
    });

    // Step 3: Click Create proposal -> wait for S20 sign sheet prepared & verified on device
    await page.getByTestId("s20-create").click();
    await page.getByTestId("s20-sign").waitFor({ state: "visible", timeout: 15_000 });
    const holdReady = await waitForSelectorOrError(
      page,
      '[data-testid="s20-hold"]:not([disabled])',
      ['[data-testid="s20-sign-stop"]', '[data-testid="s20-sign-refused"]', '[data-testid="s20-sign-error"]'],
      config.stepTimeoutMs,
    );
    if (!holdReady.ready) {
      await takeShot(page, config.outDir, "dry-s20-prepare-failed", screenshots);
      throw new Error(`Sign sheet did not reach hold state: ${holdReady.errorText ?? "unknown"}`);
    }
    const sheetText = normalizeSpace(await page.getByTestId("s20-sign").textContent());
    siteObserved.s20Sheet = { sheetText };
    await takeShot(page, config.outDir, "dry-s20-sheet", screenshots);
    steps.push({
      name: "dry.s20.prepare",
      status: "PASS",
      detail: `Sign sheet ready for proposal #${nextIndex}: "${sheetText.slice(0, 140)}"`,
    });

    // Step 4: Arm dry-refuse wallet verifier, hold-to-confirm, capture & verify exact wire message
    wallet.setExpected({
      kind: "open.create",
      multisig: config.multisig,
      vault: truth.vault,
      vaultIndex: 0,
      signer: config.member1Pubkey,
      proposalIndex: nextIndex,
      expectedInnerKind: "perp.open",
      expectedMarket: "SOL",
      expectedSide: "short",
      expectedPositionAccount: expectedPositionPda,
      caps: config.caps,
    });

    await holdConfirmButton(page, "s20-hold", { timeoutMs: config.stepTimeoutMs });

    // Wait for site to reflect the dry-refuse wallet error.
    await page.getByTestId("s20-sign-error").waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
    await takeShot(page, config.outDir, "dry-s20-after-refuse", screenshots);

    const req = wallet.requests[0];
    if (!req) {
      throw new Error("Hold completed but site never invoked solana:signTransaction on the injected wallet");
    }
    if (!req.verification.ok) {
      defects.push({
        screen: "S20-hedge-dry",
        kind: "mismatch",
        message: `Wallet verifier refused site transaction: ${req.verification.code}: ${req.verification.reason}`,
      });
      steps.push({
        name: "dry.s20.decode-check",
        status: "FAIL",
        detail: `${req.verification.code}: ${req.verification.reason}`,
      });
    } else if (req.signed) {
      throw new Error("SAFETY VIOLATION: dry-refuse wallet stub produced a signature");
    } else {
      const v = req.verification;
      const summary = v.wording.map((w) => `${w.title} (${w.lines.join("; ")})`).join(" | ");
      steps.push({
        name: "dry.s20.decode-check",
        status: "PASS",
        detail: `Verified & refused as intended: action=${v.action} proposal=#${v.proposalIndex} msgHash=${v.messageHash.slice(0, 16)}... size=${v.size}B squads=[${v.squadsInstructions.join(",")}] wording="${summary}"`,
      });
    }

    // Step 5: Confirm zero sendTransaction RPC calls were made after dry refusal
    const zeroSends = sendTxRequests.length === 0;
    steps.push({
      name: "dry.no-broadcast",
      status: zeroSends ? "PASS" : "FAIL",
      detail: zeroSends
        ? "Confirmed 0 signatures produced and 0 sendTransaction RPC requests sent"
        : `Unexpected sendTransaction requests sent: ${sendTxRequests.length}`,
    });
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    defects.push({ screen: "S20-hedge-dry", kind: "ui", message: msg });
    await takeShot(page, config.outDir, "dry-s20-error", screenshots);
    steps.push({ name: "dry.s20.flow", status: "FAIL", detail: msg });
  } finally {
    await session.close();
  }

  // Step 6: Note downstream steps (approve / execute / close) in dry mode
  const activeOrApproved = truth.proposals.filter(
    (p) => !p.stale && (p.status === "active" || p.status === "approved"),
  );
  if (activeOrApproved.length === 0) {
    steps.push({
      name: "dry.downstream",
      status: "SKIP",
      detail:
        "Approve, execute, keeper fill, and close require an on-chain proposal from create; stopped cleanly after verifying and refusing create",
    });
  } else {
    steps.push({
      name: "dry.downstream",
      status: "SKIP",
      detail: `Found ${activeOrApproved.length} existing in-flight proposal(s) on chain; not touching unrelated proposals in dry mode`,
    });
  }

  const rpcProxyStats = session.rpcProxyStats();
  logLine(
    `dry: /v1/rpc total=${rpcProxyStats.totalHttpRequests} http (${rpcProxyStats.totalRpcCalls} rpc) methods=${JSON.stringify(rpcProxyStats.byMethod)}`,
    secrets,
  );

  const nonSkipped = steps.filter((s) => s.status !== "SKIP");
  const passed = nonSkipped.filter((s) => s.status === "PASS").length;
  const allOk = passed === nonSkipped.length && sendTxRequests.length === 0;

  return {
    format: "opensquadron-web-int-report-v1",
    mode: "dry",
    status: allOk ? "PASS" : "FAIL",
    baseUrl: config.baseUrl,
    multisig: config.multisig,
    run: 1,
    stepsPassed: passed,
    stepsTotal: nonSkipped.length,
    signatures: [],
    chain: summarizeChainTruth(truth),
    site: siteObserved,
    rpcProxyStats,
    walletRequests: wallet.requests,
    sendTransactionRequests: sendTxRequests,
    steps,
    defects,
    screenshots,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

// ---- LIVE MODE ----

function decodeTxAccountPrimaryAction(txAccountBytes: Uint8Array): Extract<DecodedAction, { kind: "perp.open" | "perp.close" }> {
  const acct = decodeTransactionAccount(txAccountBytes);
  if (acct.kind !== "vault") throw new Error(`Expected vault transaction account, got ${acct.kind}`);
  const registry = createDecoderRegistry().register(JUPITER_PROGRAM_ID, (ix) => {
    const a = decodeJupiter(ix);
    return a ? { actions: [a], flags: [] } : null;
  });
  const decoded = decodeStoredMessage(acct.payload, { encoding: "compact", registry });
  const primary = decoded.actions.find(
    (a): a is Extract<DecodedAction, { kind: "perp.open" | "perp.close" }> =>
      a.kind === "perp.open" || a.kind === "perp.close",
  );
  if (!primary) throw new Error("On-chain VaultTransaction does not decode to a Jupiter perp.open or perp.close");
  return primary;
}

async function waitS11Result(page: Page, expectedWord: string): Promise<void> {
  const result = page.getByTestId("s11-result");
  await result.waitFor({ state: "visible", timeout: SHEET_RESULT_TIMEOUT_MS });
  const text = normalizeSpace(await result.textContent());
  if (!text.toLowerCase().includes(expectedWord.toLowerCase())) {
    const errLine =
      (await page.getByTestId("s11-error-line").count()) > 0
        ? normalizeSpace(await page.getByTestId("s11-error-line").textContent())
        : "";
    throw new Error(`Sign sheet resolved to "${text}"${errLine ? `: ${errLine}` : ""}`);
  }
}

async function runLiveSignStep(params: {
  readonly browser: Browser;
  readonly config: DriverConfig;
  readonly rpc: ReturnType<typeof createCut1Rpc>;
  readonly resumeChain: ResumeChainClient;
  readonly resumed: boolean;
  readonly journal: IntegrationJournal;
  readonly run: JournalRunRecord;
  readonly stepName: CycleStepName;
  readonly signerKeypair: Keypair;
  readonly walletLabel: string;
  readonly expected: ExpectedWalletAction;
  readonly executeUi: (page: Page) => Promise<void>;
  readonly waitConfirmedUi: (page: Page) => Promise<void>;
  readonly defects: SiteDefect[];
  readonly sendTxRequests: string[];
  readonly screenshots: string[];
  readonly secrets: readonly string[];
}): Promise<{ readonly signature: Sig; readonly slot: number; readonly proposalIndex: U64 }> {
  const key = stepKey(params.run.runIndex, params.stepName);
  const reconciled = await reconcileStepOnResume({
    run: params.run,
    stepName: params.stepName,
    stepKey: key,
    resumed: params.resumed,
    multisig: params.config.multisig,
    proposalIndex: params.expected.proposalIndex,
    signer: params.expected.signer,
    chain: params.resumeChain,
  });

  if (reconciled.action === "skip") {
    if (!reconciled.step.signature) {
      throw new Error(`Journal step ${key} is marked ${reconciled.step.status} without a signature`);
    }
    return {
      signature: reconciled.step.signature,
      slot: reconciled.step.slot ?? 0,
      proposalIndex: reconciled.step.proposalIndex ?? params.expected.proposalIndex,
    };
  }

  if (reconciled.action === "confirmed") {
    logLine(`live: resumed ${key} confirmed on chain without sending: ${reconciled.detail}`, params.secrets);
    recordStepConfirmed(
      params.config.journalPath,
      params.journal,
      params.run,
      key,
      {
        signature: reconciled.signature,
        slot: reconciled.slot,
        proposalIndex: reconciled.proposalIndex,
        signer: params.expected.signer,
        detail: reconciled.detail,
        ...(reconciled.supersededSignature ? { supersededSignature: reconciled.supersededSignature } : {}),
      },
      params.secrets,
    );
    return {
      signature: reconciled.signature,
      slot: reconciled.slot,
      proposalIndex: reconciled.proposalIndex,
    };
  }

  if (reconciled.action === "stop") {
    throw new Error(`${reconciled.code}: ${reconciled.reason}`);
  }

  if (reconciled.action === "retry") {
    logLine(`live: retrying ${key} after proving prior signature expired: ${reconciled.reason}`, params.secrets);
    supersedeFailedSignature(
      params.config.journalPath,
      params.journal,
      params.run,
      key,
      reconciled.supersededSignature,
      reconciled.reason,
      params.secrets,
    );
  }

  // Enforce running lamports/USDC spend caps BEFORE opening the wallet.
  if (params.run.preflight) {
    const currentBalances = (
      await readVerifiedBalances(params.rpc, {
        vault: params.journal.vault,
        member1: params.config.member1Pubkey,
        member2: params.config.member2Pubkey,
        rentPayer: params.run.preflight.balances.rentPayerAddress,
      })
    ).balances;
    assertRunSpendWithinCaps({
      before: params.run.preflight.balances,
      current: currentBalances,
      member1: params.config.member1Pubkey,
      member2: params.config.member2Pubkey,
      caps: params.config.caps,
      nextEstimatedLamports: "5000000", // conservative 0.005 SOL headroom for rent+fee
      positionClosed: false,
    });
  }

  let capturedSig: Sig | null = null;
  let capturedProposalIndex: U64 = params.expected.proposalIndex;
  let capturedLastValidBlockHeight: number | undefined;
  let sessionRef: PageSession | null = null;

  const resolveLastValidBlockHeight = async (wireBytes: Uint8Array): Promise<number | undefined> => {
    try {
      const parsed = parseTransaction(wireBytes);
      const observed = sessionRef?.lastValidBlockHeightFor(parsed.message.recentBlockhash);
      if (observed !== undefined) return observed;
    } catch {
      // Fall through to conservative RPC blockhash lookup.
    }
    try {
      const latest = await params.rpc.getLatestBlockhash({ commitment: "confirmed" });
      return latest.lastValidBlockHeight;
    } catch {
      return undefined;
    }
  };

  const session = await createSession(
    params.browser,
    params.config,
    {
      kind: "live-guarded",
      signer: params.signerKeypair,
      beforeSign: async (verified) => {
        capturedProposalIndex = verified.proposalIndex;
        capturedLastValidBlockHeight = await resolveLastValidBlockHeight(verified.checked.bytes);
        const summary = verified.wording.map((w) => w.title).join("; ");
        recordStepBeforeSign(
          params.config.journalPath,
          params.journal,
          params.run,
          key,
          {
            proposalIndex: verified.proposalIndex,
            messageHash: verified.messageHash,
            ...(capturedLastValidBlockHeight !== undefined ? { lastValidBlockHeight: capturedLastValidBlockHeight } : {}),
            signer: verified.feePayer,
            decodedSummary: summary,
          },
          params.secrets,
        );
      },
      afterSign: (verified, signature) => {
        capturedSig = signature;
        recordStepSigned(
          params.config.journalPath,
          params.journal,
          params.run,
          key,
          {
            proposalIndex: verified.proposalIndex,
            messageHash: verified.messageHash,
            signature,
            ...(capturedLastValidBlockHeight !== undefined ? { lastValidBlockHeight: capturedLastValidBlockHeight } : {}),
            signer: verified.feePayer,
          },
          params.secrets,
        );
      },
    },
    params.walletLabel,
    params.defects,
    params.sendTxRequests,
    params.secrets,
  );
  sessionRef = session;

  session.wallet.setExpected(params.expected);
  session.setScreen(key);

  try {
    await params.executeUi(session.page);
    await params.waitConfirmedUi(session.page);
    await takeShot(session.page, params.config.outDir, `live-${key}`, params.screenshots);

    if (!capturedSig) {
      throw new Error(`Step ${key} completed UI flow without producing a verified wallet signature`);
    }
    const status = await params.rpc.confirm(capturedSig, {
      commitment: "confirmed",
      timeoutMs: SHEET_RESULT_TIMEOUT_MS,
      ...(capturedLastValidBlockHeight !== undefined ? { lastValidBlockHeight: capturedLastValidBlockHeight } : {}),
    });
    if (status.err !== null) {
      throw new Error(`Transaction ${capturedSig} failed on chain: ${JSON.stringify(status.err)}`);
    }
    recordStepConfirmed(
      params.config.journalPath,
      params.journal,
      params.run,
      key,
      {
        proposalIndex: capturedProposalIndex,
        signature: capturedSig,
        ...(capturedLastValidBlockHeight !== undefined ? { lastValidBlockHeight: capturedLastValidBlockHeight } : {}),
        slot: status.slot,
        signer: params.signerKeypair.publicKey.toBase58(),
      },
      params.secrets,
    );
    return { signature: capturedSig, slot: status.slot, proposalIndex: capturedProposalIndex };
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), params.secrets);
    recordStepFailed(
      params.config.journalPath,
      params.journal,
      params.run,
      key,
      e instanceof WalletGuardRefusalError ? "refused" : "failed",
      msg,
      params.secrets,
    );
    await takeShot(session.page, params.config.outDir, `live-${key}-fail`, params.screenshots);
    throw e;
  } finally {
    await session.close();
  }
}

async function runLiveMode(
  browser: Browser,
  config: DriverConfig,
  secrets: readonly string[],
): Promise<DriverReport> {
  const startedAt = new Date().toISOString();
  const steps: StepOutcome[] = [];
  const defects: SiteDefect[] = [];
  const screenshots: string[] = [];
  const sendTxRequests: string[] = [];

  if (!config.keyFiles || !config.journalPath) {
    throw new ConfigError("LIVE_CONFIG_MISSING", "Live mode requires keyFiles and journalPath");
  }

  // Load keypairs strictly inside Node; verify they match expected rehearsal members.
  const member1 = loadKeypairFromFile(config.keyFiles.member1KeyFile, "member1");
  const member2 = loadKeypairFromFile(config.keyFiles.member2KeyFile, "member2");
  const rentPayer = loadKeypairFromFile(config.keyFiles.rentPayerKeyFile, "rentPayer");

  if (member1.publicKey.toBase58() !== config.member1Pubkey) {
    throw new ConfigError(
      "MEMBER1_KEY_MISMATCH",
      `OSQ_MEMBER1_KEY_FILE pubkey ${member1.publicKey.toBase58()} does not match expected member1 ${config.member1Pubkey}`,
    );
  }
  if (member2.publicKey.toBase58() !== config.member2Pubkey) {
    throw new ConfigError(
      "MEMBER2_KEY_MISMATCH",
      `OSQ_MEMBER2_KEY_FILE pubkey ${member2.publicKey.toBase58()} does not match expected member2 ${config.member2Pubkey}`,
    );
  }

  const rpcPair = createCut1EndpointPair(config.rpcPrimary, config.rpcSecondary, config.accessHeaders, config.baseOrigin);
  const rpc = rpcPair.paired;
  const resumeChain = createResumeChainClient(rpcPair);
  const initialSnap = await loadSquadron(rpc, config.multisig);
  const vault = initialSnap.vaults.find((v) => v.index === 0)?.address;
  if (!vault) throw new Error(`Squadron ${config.multisig} has no vault 0`);

  const { journal, resumed } = openOrCreateJournal(
    config.journalPath,
    {
      mode: "live",
      baseUrl: config.baseUrl,
      multisig: config.multisig,
      vault,
      runsPlanned: config.runs,
      caps: config.caps,
    },
    secrets,
  );
  logLine(`live: journal=${config.journalPath} resumed=${resumed} runs=${config.runs}`, secrets);

  const positionPda = jupiterSolShortPositionPda(vault);
  let completedRuns = 0;

  try {
    for (let runIndex = 1; runIndex <= config.runs; runIndex++) {
      const run = ensureRunRecord(journal, runIndex);
      if (run.status === "completed") {
        completedRuns += 1;
        for (const stepName of CYCLE_STEP_NAMES) {
          steps.push({ name: stepKey(runIndex, stepName), status: "PASS", detail: "Resumed (already completed)" });
        }
        continue;
      }

      const openAlreadyFilled = planStepResume(run, stepKey(runIndex, "open.fill")).action === "skip";
      const truth = await runLivePreflight(rpc, {
        multisig: config.multisig,
        member1: config.member1Pubkey,
        member2: config.member2Pubkey,
        rentPayer: rentPayer.publicKey.toBase58(),
        allowedJournalIndexes: ownedProposalIndexes(journal),
        allowOpenPosition: openAlreadyFilled,
        ratioPct: config.ratioPct,
      }, {
        onRetry: (attempt, e) => logLine(`run${runIndex}.preflight: attempt ${attempt} read a stale oracle (${e instanceof Error ? e.message : String(e)}); re-reading in 5 s`, secrets),
      });

      if (!run.preflight) {
        run.preflight = {
          balances: truth.balances,
          transactionIndex: truth.snapshot.transactionIndex,
          openPositions: truth.positions.length,
          endpoints: truth.endpoints,
          verifiedAt: new Date().toISOString(),
        };
        saveJournalAtomic(config.journalPath, journal, secrets);
      }
      steps.push({
        name: `run${runIndex}.preflight`,
        status: "PASS",
        detail: `vaultSOL=${formatLamportsToSol(truth.balances.vaultLamports)} vaultUSDC=${formatRawUsdc(truth.balances.vaultUsdcRaw)}`,
      });

      // ---- OPEN CYCLE ----
      const openIdxExpected = run.openProposalIndex ?? (BigInt(truth.snapshot.transactionIndex) + 1n).toString();
      const openCreate = await runLiveSignStep({
        browser,
        config,
        rpc,
        resumeChain,
        resumed,
        journal,
        run,
        stepName: "open.create",
        signerKeypair: member1,
        walletLabel: "Rehearsal Member 1",
        expected: {
          kind: "open.create",
          multisig: config.multisig,
          vault,
          vaultIndex: 0,
          signer: config.member1Pubkey,
          proposalIndex: openIdxExpected,
          expectedInnerKind: "perp.open",
          expectedMarket: "SOL",
          expectedSide: "short",
          expectedPositionAccount: positionPda,
          caps: config.caps,
        },
        executeUi: async (page) => {
          await page.goto(`${config.baseUrl}/s/${config.multisig}/hedge`, { waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
          await applyConnectionSettingsInUi(page, config);
          await page.getByTestId("s20-create").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
          const ready = await waitForSelectorOrError(page, '[data-testid="s20-create"]:not([disabled])', ['[data-testid="s20-error"]'], config.stepTimeoutMs);
          if (!ready.ready) throw new Error(`S20 create did not enable: ${ready.errorText ?? "disabled"}`);
          await page.getByTestId("s20-create").click();
          await page.getByTestId("s20-sign").waitFor({ state: "visible", timeout: 15_000 });
          await holdConfirmButton(page, "s20-hold", { timeoutMs: config.stepTimeoutMs });
        },
        waitConfirmedUi: async (page) => {
          await page.getByTestId("s20-toast").waitFor({ state: "visible", timeout: SHEET_RESULT_TIMEOUT_MS });
        },
        defects,
        sendTxRequests,
        screenshots,
        secrets,
      });
      run.openProposalIndex = openCreate.proposalIndex;
      run.positionAccount = positionPda;
      saveJournalAtomic(config.journalPath, journal, secrets);
      steps.push({ name: stepKey(runIndex, "open.create"), status: "PASS", detail: `proposal=#${openCreate.proposalIndex} sig=${openCreate.signature}` });

      // Check whether Member 1 approval was bundled in create.
      const openTxVerified = await readVerifiedTransactionAccount(rpc, config.multisig, openCreate.proposalIndex);
      const openProposals = await loadProposals(rpc, config.multisig, { limit: 10 });
      const openProposal = openProposals.find((p) => p.index === openCreate.proposalIndex);
      if (!openProposal) throw new Error(`Open proposal #${openCreate.proposalIndex} not found on chain after create`);

      if (openProposal.approved.includes(config.member1Pubkey)) {
        recordStepConfirmed(
          config.journalPath,
          journal,
          run,
          stepKey(runIndex, "open.approve1"),
          {
            status: "skipped_bundled",
            proposalIndex: openCreate.proposalIndex,
            signature: openCreate.signature,
            slot: openCreate.slot,
            signer: config.member1Pubkey,
            detail: "Bundled with vault_transaction_create via alsoApprove",
          },
          secrets,
        );
        steps.push({ name: stepKey(runIndex, "open.approve1"), status: "PASS", detail: "Bundled in open.create" });
      } else {
        const app1 = await runLiveSignStep({
          browser,
          config,
          rpc,
          resumeChain,
          resumed,
          journal,
          run,
          stepName: "open.approve1",
          signerKeypair: member1,
          walletLabel: "Rehearsal Member 1",
          expected: {
            kind: "approve",
            multisig: config.multisig,
            vault,
            vaultIndex: 0,
            signer: config.member1Pubkey,
            proposalIndex: openCreate.proposalIndex,
            expectedInnerKind: "perp.open",
            expectedPositionAccount: positionPda,
            transactionAccount: openTxVerified.transactionAccount,
            caps: config.caps,
          },
          executeUi: async (page) => {
            await page.goto(`${config.baseUrl}/s/${config.multisig}/proposals/${openCreate.proposalIndex}/sign/approve`, {
              waitUntil: "domcontentloaded",
              timeout: config.stepTimeoutMs,
            });
            await applyConnectionSettingsInUi(page, config);
            await holdConfirmButton(page, "s11-hold", { timeoutMs: config.stepTimeoutMs });
          },
          waitConfirmedUi: async (page) => {
            await waitS11Result(page, "Approved");
          },
          defects,
          sendTxRequests,
          screenshots,
          secrets,
        });
        steps.push({ name: stepKey(runIndex, "open.approve1"), status: "PASS", detail: `sig=${app1.signature}` });
      }

      // Member 2 approval on S11
      const openApp2 = await runLiveSignStep({
        browser,
        config,
        rpc,
        resumeChain,
        resumed,
        journal,
        run,
        stepName: "open.approve2",
        signerKeypair: member2,
        walletLabel: "Rehearsal Member 2",
        expected: {
          kind: "approve",
          multisig: config.multisig,
          vault,
          vaultIndex: 0,
          signer: config.member2Pubkey,
          proposalIndex: openCreate.proposalIndex,
          expectedInnerKind: "perp.open",
          expectedPositionAccount: positionPda,
          transactionAccount: openTxVerified.transactionAccount,
          caps: config.caps,
        },
        executeUi: async (page) => {
          await page.goto(`${config.baseUrl}/s/${config.multisig}/proposals/${openCreate.proposalIndex}/sign/approve`, {
            waitUntil: "domcontentloaded",
            timeout: config.stepTimeoutMs,
          });
          await applyConnectionSettingsInUi(page, config);
          await holdConfirmButton(page, "s11-hold", { timeoutMs: config.stepTimeoutMs });
        },
        waitConfirmedUi: async (page) => {
          await waitS11Result(page, "Approved");
        },
        defects,
        sendTxRequests,
        screenshots,
        secrets,
      });
      steps.push({ name: stepKey(runIndex, "open.approve2"), status: "PASS", detail: `sig=${openApp2.signature}` });

      // Time-lock wait (60s)
      if (planStepResume(run, stepKey(runIndex, "open.timelock")).action !== "skip") {
        const afterApp = (await loadProposals(rpc, config.multisig, { limit: 10 })).find((p) => p.index === openCreate.proposalIndex);
        const waitMs = Math.max(0, (afterApp?.executableAt ?? Date.now() + 62_000) - Date.now()) + 3_000;
        logLine(`live: waiting ${Math.ceil(waitMs / 1000)}s for open proposal #${openCreate.proposalIndex} time lock`, secrets);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        recordStepConfirmed(
          config.journalPath,
          journal,
          run,
          stepKey(runIndex, "open.timelock"),
          { proposalIndex: openCreate.proposalIndex, detail: `Waited ${Math.ceil(waitMs / 1000)}s for time lock` },
          secrets,
        );
      }
      steps.push({ name: stepKey(runIndex, "open.timelock"), status: "PASS", detail: "Time lock released" });

      // Execute open on S11
      const openAction = decodeTxAccountPrimaryAction(openTxVerified.transactionAccount);
      const openBaseline = await captureKeeperBaseline(rpc, {
        multisig: config.multisig,
        transactionIndex: openCreate.proposalIndex,
        actions: [openAction],
      });
      const openExec = await runLiveSignStep({
        browser,
        config,
        rpc,
        resumeChain,
        resumed,
        journal,
        run,
        stepName: "open.execute",
        signerKeypair: member1,
        walletLabel: "Rehearsal Member 1",
        expected: {
          kind: "execute",
          multisig: config.multisig,
          vault,
          vaultIndex: 0,
          signer: config.member1Pubkey,
          proposalIndex: openCreate.proposalIndex,
          expectedInnerKind: "perp.open",
          expectedPositionAccount: positionPda,
          transactionAccount: openTxVerified.transactionAccount,
          caps: config.caps,
        },
        executeUi: async (page) => {
          await page.goto(`${config.baseUrl}/s/${config.multisig}/proposals/${openCreate.proposalIndex}/sign/execute`, {
            waitUntil: "domcontentloaded",
            timeout: config.stepTimeoutMs,
          });
          await applyConnectionSettingsInUi(page, config);
          await holdConfirmButton(page, "s11-hold", { timeoutMs: config.stepTimeoutMs });
        },
        waitConfirmedUi: async (page) => {
          await waitS11Result(page, "Executed");
        },
        defects,
        sendTxRequests,
        screenshots,
        secrets,
      });
      steps.push({ name: stepKey(runIndex, "open.execute"), status: "PASS", detail: `sig=${openExec.signature}` });

      // Wait for keeper open fill + verify position displayed on S19
      if (planStepResume(run, stepKey(runIndex, "open.fill")).action !== "skip") {
        const fill = await waitForKeeperSettlement(rpc, {
          multisig: config.multisig,
          vault,
          proposalIndex: openCreate.proposalIndex,
          executeSig: openExec.signature,
          action: openAction,
          baseline: openBaseline,
          timeoutMs: config.keeperTimeoutMs,
        });
        // Verify S19 displays the newly opened position.
        const checkSession = await createSession(
          browser,
          config,
          { kind: "non-member", publicKey: Keypair.generate().publicKey.toBase58() },
          "Position Observer",
          defects,
          sendTxRequests,
          secrets,
        );
        try {
          await checkSession.page.goto(`${config.baseUrl}/s/${config.multisig}/positions`, {
            waitUntil: "domcontentloaded",
            timeout: config.stepTimeoutMs,
          });
          await applyConnectionSettingsInUi(checkSession.page, config);
          await checkSession.page.getByTestId(s19RowTestId(positionPda)).waitFor({ state: "visible", timeout: config.stepTimeoutMs });
          await takeShot(checkSession.page, config.outDir, `live-run${runIndex}-open-position`, screenshots);
        } finally {
          await checkSession.close();
        }
        recordStepConfirmed(
          config.journalPath,
          journal,
          run,
          stepKey(runIndex, "open.fill"),
          {
            proposalIndex: openCreate.proposalIndex,
            ...(fill.fillSig ? { signature: fill.fillSig } : {}),
            detail: `Keeper filled open position ${positionPda}`,
          },
          secrets,
        );
      }
      steps.push({ name: stepKey(runIndex, "open.fill"), status: "PASS", detail: `position=${positionPda} visible on S19` });

      // ---- CLOSE CYCLE ----
      const snapBeforeClose = await loadSquadron(rpc, config.multisig);
      const closeIdxExpected = run.closeProposalIndex ?? (BigInt(snapBeforeClose.transactionIndex) + 1n).toString();
      const closeCreate = await runLiveSignStep({
        browser,
        config,
        rpc,
        resumeChain,
        resumed,
        journal,
        run,
        stepName: "close.create",
        signerKeypair: member1,
        walletLabel: "Rehearsal Member 1",
        expected: {
          kind: "close.create",
          multisig: config.multisig,
          vault,
          vaultIndex: 0,
          signer: config.member1Pubkey,
          proposalIndex: closeIdxExpected,
          expectedInnerKind: "perp.close",
          expectedMarket: "SOL",
          expectedSide: "short",
          expectedPositionAccount: positionPda,
          caps: config.caps,
        },
        executeUi: async (page) => {
          await page.goto(`${config.baseUrl}/s/${config.multisig}/positions`, { waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
          await applyConnectionSettingsInUi(page, config);
          await page.getByTestId(`s19-close-${positionPda}`).waitFor({ state: "visible", timeout: config.stepTimeoutMs });
          await page.getByTestId(`s19-close-${positionPda}`).click();
          await page.getByTestId("s19-close-sheet").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
          await holdConfirmButton(page, "s19-close-hold", { timeoutMs: config.stepTimeoutMs });
        },
        waitConfirmedUi: async (page) => {
          await page.waitForURL(new RegExp(`/s/${config.multisig}/proposals/${closeIdxExpected}`), { timeout: SHEET_RESULT_TIMEOUT_MS });
        },
        defects,
        sendTxRequests,
        screenshots,
        secrets,
      });
      run.closeProposalIndex = closeCreate.proposalIndex;
      saveJournalAtomic(config.journalPath, journal, secrets);
      steps.push({ name: stepKey(runIndex, "close.create"), status: "PASS", detail: `proposal=#${closeCreate.proposalIndex} sig=${closeCreate.signature}` });

      const closeTxVerified = await readVerifiedTransactionAccount(rpc, config.multisig, closeCreate.proposalIndex);
      const closeProposals = await loadProposals(rpc, config.multisig, { limit: 10 });
      const closeProposal = closeProposals.find((p) => p.index === closeCreate.proposalIndex);
      if (!closeProposal) throw new Error(`Close proposal #${closeCreate.proposalIndex} not found on chain after create`);

      if (closeProposal.approved.includes(config.member1Pubkey)) {
        recordStepConfirmed(
          config.journalPath,
          journal,
          run,
          stepKey(runIndex, "close.approve1"),
          {
            status: "skipped_bundled",
            proposalIndex: closeCreate.proposalIndex,
            signature: closeCreate.signature,
            slot: closeCreate.slot,
            signer: config.member1Pubkey,
            detail: "Bundled with vault_transaction_create via alsoApprove",
          },
          secrets,
        );
        steps.push({ name: stepKey(runIndex, "close.approve1"), status: "PASS", detail: "Bundled in close.create" });
      } else {
        const app1 = await runLiveSignStep({
          browser,
          config,
          rpc,
          resumeChain,
          resumed,
          journal,
          run,
          stepName: "close.approve1",
          signerKeypair: member1,
          walletLabel: "Rehearsal Member 1",
          expected: {
            kind: "approve",
            multisig: config.multisig,
            vault,
            vaultIndex: 0,
            signer: config.member1Pubkey,
            proposalIndex: closeCreate.proposalIndex,
            expectedInnerKind: "perp.close",
            expectedPositionAccount: positionPda,
            transactionAccount: closeTxVerified.transactionAccount,
            caps: config.caps,
          },
          executeUi: async (page) => {
            await page.goto(`${config.baseUrl}/s/${config.multisig}/proposals/${closeCreate.proposalIndex}/sign/approve`, {
              waitUntil: "domcontentloaded",
              timeout: config.stepTimeoutMs,
            });
            await applyConnectionSettingsInUi(page, config);
            await holdConfirmButton(page, "s11-hold", { timeoutMs: config.stepTimeoutMs });
          },
          waitConfirmedUi: async (page) => {
            await waitS11Result(page, "Approved");
          },
          defects,
          sendTxRequests,
          screenshots,
          secrets,
        });
        steps.push({ name: stepKey(runIndex, "close.approve1"), status: "PASS", detail: `sig=${app1.signature}` });
      }

      const closeApp2 = await runLiveSignStep({
        browser,
        config,
        rpc,
        resumeChain,
        resumed,
        journal,
        run,
        stepName: "close.approve2",
        signerKeypair: member2,
        walletLabel: "Rehearsal Member 2",
        expected: {
          kind: "approve",
          multisig: config.multisig,
          vault,
          vaultIndex: 0,
          signer: config.member2Pubkey,
          proposalIndex: closeCreate.proposalIndex,
          expectedInnerKind: "perp.close",
          expectedPositionAccount: positionPda,
          transactionAccount: closeTxVerified.transactionAccount,
          caps: config.caps,
        },
        executeUi: async (page) => {
          await page.goto(`${config.baseUrl}/s/${config.multisig}/proposals/${closeCreate.proposalIndex}/sign/approve`, {
            waitUntil: "domcontentloaded",
            timeout: config.stepTimeoutMs,
          });
          await applyConnectionSettingsInUi(page, config);
          await holdConfirmButton(page, "s11-hold", { timeoutMs: config.stepTimeoutMs });
        },
        waitConfirmedUi: async (page) => {
          await waitS11Result(page, "Approved");
        },
        defects,
        sendTxRequests,
        screenshots,
        secrets,
      });
      steps.push({ name: stepKey(runIndex, "close.approve2"), status: "PASS", detail: `sig=${closeApp2.signature}` });

      if (planStepResume(run, stepKey(runIndex, "close.timelock")).action !== "skip") {
        const afterApp = (await loadProposals(rpc, config.multisig, { limit: 10 })).find((p) => p.index === closeCreate.proposalIndex);
        const waitMs = Math.max(0, (afterApp?.executableAt ?? Date.now() + 62_000) - Date.now()) + 3_000;
        logLine(`live: waiting ${Math.ceil(waitMs / 1000)}s for close proposal #${closeCreate.proposalIndex} time lock`, secrets);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        recordStepConfirmed(
          config.journalPath,
          journal,
          run,
          stepKey(runIndex, "close.timelock"),
          { proposalIndex: closeCreate.proposalIndex, detail: `Waited ${Math.ceil(waitMs / 1000)}s for time lock` },
          secrets,
        );
      }
      steps.push({ name: stepKey(runIndex, "close.timelock"), status: "PASS", detail: "Time lock released" });

      const closeAction = decodeTxAccountPrimaryAction(closeTxVerified.transactionAccount);
      const closeBaseline = await captureKeeperBaseline(rpc, {
        multisig: config.multisig,
        transactionIndex: closeCreate.proposalIndex,
        actions: [closeAction],
      });
      const closeExec = await runLiveSignStep({
        browser,
        config,
        rpc,
        resumeChain,
        resumed,
        journal,
        run,
        stepName: "close.execute",
        signerKeypair: member1,
        walletLabel: "Rehearsal Member 1",
        expected: {
          kind: "execute",
          multisig: config.multisig,
          vault,
          vaultIndex: 0,
          signer: config.member1Pubkey,
          proposalIndex: closeCreate.proposalIndex,
          expectedInnerKind: "perp.close",
          expectedPositionAccount: positionPda,
          transactionAccount: closeTxVerified.transactionAccount,
          caps: config.caps,
        },
        executeUi: async (page) => {
          await page.goto(`${config.baseUrl}/s/${config.multisig}/proposals/${closeCreate.proposalIndex}/sign/execute`, {
            waitUntil: "domcontentloaded",
            timeout: config.stepTimeoutMs,
          });
          await applyConnectionSettingsInUi(page, config);
          await holdConfirmButton(page, "s11-hold", { timeoutMs: config.stepTimeoutMs });
        },
        waitConfirmedUi: async (page) => {
          await waitS11Result(page, "Executed");
        },
        defects,
        sendTxRequests,
        screenshots,
        secrets,
      });
      steps.push({ name: stepKey(runIndex, "close.execute"), status: "PASS", detail: `sig=${closeExec.signature}` });

      if (planStepResume(run, stepKey(runIndex, "close.fill")).action !== "skip") {
        const fill = await waitForKeeperSettlement(rpc, {
          multisig: config.multisig,
          vault,
          proposalIndex: closeCreate.proposalIndex,
          executeSig: closeExec.signature,
          action: closeAction,
          baseline: closeBaseline,
          timeoutMs: config.keeperTimeoutMs,
        });
        const checkSession = await createSession(
          browser,
          config,
          { kind: "non-member", publicKey: Keypair.generate().publicKey.toBase58() },
          "Position Observer",
          defects,
          sendTxRequests,
          secrets,
        );
        try {
          await checkSession.page.goto(`${config.baseUrl}/s/${config.multisig}/positions`, {
            waitUntil: "domcontentloaded",
            timeout: config.stepTimeoutMs,
          });
          await applyConnectionSettingsInUi(checkSession.page, config);
          await checkSession.page.getByTestId("s19-empty").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
          await takeShot(checkSession.page, config.outDir, `live-run${runIndex}-closed`, screenshots);
        } finally {
          await checkSession.close();
        }
        recordStepConfirmed(
          config.journalPath,
          journal,
          run,
          stepKey(runIndex, "close.fill"),
          {
            proposalIndex: closeCreate.proposalIndex,
            ...(fill.fillSig ? { signature: fill.fillSig } : {}),
            detail: `Keeper filled close for ${positionPda}`,
          },
          secrets,
        );
      }
      steps.push({ name: stepKey(runIndex, "close.fill"), status: "PASS", detail: "Position closed and S19 empty" });

      // Post-flight check
      const post = await runLivePostflight(rpc, {
        multisig: config.multisig,
        vault,
        member1: config.member1Pubkey,
        member2: config.member2Pubkey,
        rentPayer: rentPayer.publicKey.toBase58(),
        initialBalances: run.preflight.balances,
        caps: config.caps,
      });
      run.postflight = {
        balances: post.balances,
        spendDelta: post.spendDelta,
        openPositions: post.positions.length,
        endpoints: post.endpoints,
        verifiedAt: new Date().toISOString(),
      };
      run.status = "completed";
      saveJournalAtomic(config.journalPath, journal, secrets);
      completedRuns += 1;
      steps.push({ name: `run${runIndex}.postflight`, status: "PASS", detail: post.summary });
    }

    journal.status = "completed";
    saveJournalAtomic(config.journalPath, journal, secrets);
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    journal.status = e instanceof WalletGuardRefusalError ? "stopped" : "failed";
    journal.lastError = msg;
    saveJournalAtomic(config.journalPath, journal, secrets);
    steps.push({ name: "live.stop", status: "FAIL", detail: msg });
  }

  const sigs = collectSignatures(journal);
  const stepsPassed = steps.filter((s) => s.status === "PASS").length;
  const ok = journal.status === "completed" && completedRuns === config.runs;

  return {
    format: "opensquadron-web-int-report-v1",
    mode: "live",
    status: ok ? "PASS" : "FAIL",
    baseUrl: config.baseUrl,
    multisig: config.multisig,
    run: completedRuns,
    stepsPassed,
    stepsTotal: steps.length,
    signatures: sigs,
    walletRequests: [],
    sendTransactionRequests: sendTxRequests,
    steps,
    defects,
    screenshots,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

/**
 * `list-check`: read-only. Opens S03 on the site as the given member (a wallet that refuses every
 * signature), with the book a device holds right after it created the squadron, and reports
 * whether the squadron's row appears with its link, across a full reload, plus what each RPC read
 * on the screen returned. With `--member`, also reports whether "Find with my key" lists it.
 */
async function runListCheckMode(browser: Browser, config: DriverConfig, secrets: readonly string[]): Promise<DriverReport> {
  const startedAt = new Date().toISOString();
  const steps: StepOutcome[] = [];
  const defects: SiteDefect[] = [];
  const screenshots: string[] = [];
  const sendTxRequests: string[] = [];
  const siteObserved: Record<string, unknown> = {};
  const chainObserved: Record<string, unknown> = {};
  const multisig = config.multisig;

  // Step 1: the squadron on chain, read from both endpoints.
  const rpc = createCut1Rpc(config.rpcPrimary, config.rpcSecondary, config.accessHeaders, config.baseOrigin);
  try {
    const both = await rpc.readVerified([multisig], { commitment: "confirmed" });
    const present = both.accounts[0] !== null && both.accounts[0] !== undefined;
    chainObserved.multisig = { match: both.read.match, present, endpoints: both.read.endpoints, slots: both.read.accounts.map((a) => a.slot) };
    if (!both.read.match || !present) throw new Error(`Squadron account match=${both.read.match} present=${present}`);
    const snap = await loadSquadron(rpc, multisig);
    const member = config.listMember;
    chainObserved.snapshot = { threshold: snap.threshold, members: snap.members.length, vaults: snap.vaults.map((v) => v.address) };
    if (member !== null) chainObserved.memberListed = snap.members.some((m) => m.key === member);
    steps.push({
      name: "list-check.chain",
      status: member !== null && chainObserved.memberListed !== true ? "FAIL" : "PASS",
      detail: `match=true present=true threshold=${snap.threshold} of ${snap.members.length}${member !== null ? ` member=${String(chainObserved.memberListed)}` : ""}`,
    });
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    steps.push({ name: "list-check.chain", status: "FAIL", detail: msg });
  }

  const identity = config.listMember ?? Keypair.generate().publicKey.toBase58();
  const session = await createSession(
    browser,
    config,
    { kind: "non-member", publicKey: identity },
    "List Check",
    defects,
    sendTxRequests,
    secrets,
  );
  const { page } = session;
  const reads: (RpcReadRecord & { screen: string; at: string })[] = [];
  let screen = "boot";
  const rpcHosts = new Set([new URL(config.rpcPrimary).host, new URL(config.rpcSecondary).host]);
  page.on("response", async (res) => {
    const req = res.request();
    if (req.method() !== "POST" || !rpcHosts.has(new URL(req.url()).host)) return;
    try {
      const text = await res.text();
      for (const r of summarizeRpcExchange(req.url(), res.status(), req.postData(), text, [multisig])) {
        if (reads.length < 400) reads.push({ ...r, screen, at: new Date().toISOString() });
      }
    } catch {
      // Body unavailable after navigation.
    }
  });
  const rowLink = page.locator(`[data-testid="s03-row-${multisig}"] a[href="/s/${multisig}"]`);
  const rowState = async () => {
    const row = page.getByTestId(`s03-row-${multisig}`);
    if ((await row.count()) === 0) return { row: false };
    return {
      row: true,
      link: (await rowLink.count()) > 0,
      state: (await row.getAttribute("data-state")) ?? null,
      text: normalizeSpace(await row.textContent()).slice(0, 160),
    };
  };
  const waitRow = async (name: string) => {
    screen = name;
    session.setScreen(name);
    const t0 = Date.now();
    try {
      await page.getByTestId("s03").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      await rowLink.waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      const seen = await rowState();
      siteObserved[name] = { ...seen, ms: Date.now() - t0 };
      await takeShot(page, config.outDir, `list-check-${name}`, screenshots);
      steps.push({ name: `list-check.${name}`, status: "PASS", detail: `Row with link after ${Date.now() - t0} ms: ${String(seen.text)}` });
    } catch (e) {
      const seen = await rowState().catch(() => ({ row: false }));
      siteObserved[name] = { ...seen, ms: Date.now() - t0 };
      await takeShot(page, config.outDir, `list-check-${name}-missing`, screenshots);
      const msg = redactText(e instanceof Error ? e.message.split("\n")[0]! : String(e), secrets);
      steps.push({ name: `list-check.${name}`, status: "FAIL", detail: `${msg}; row=${JSON.stringify(seen)}` });
    }
  };

  try {
    // Step 2 (with --member): discovery by member key, on a device that has never seen the squadron.
    await page.goto(`${config.baseUrl}/squadrons`, { waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
    await page.getByTestId("s03").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
    await applyConnectionSettingsInUi(page, config);
    if (config.listMember !== null) {
      screen = "discover";
      session.setScreen("discover");
      try {
        await page.getByTestId("s03-add").click();
        await page.getByTestId("s03-add-sheet").waitFor({ state: "visible", timeout: 10_000 });
        await page.getByTestId("s03-add-discover").click();
        const found = await waitForSelectorOrError(
          page,
          `[data-testid="s03-discover-${multisig}"]`,
          ['[data-testid="s03-discover-empty"]'],
          config.stepTimeoutMs,
        );
        siteObserved.discover = found;
        await takeShot(page, config.outDir, "list-check-discover", screenshots);
        steps.push({ name: "list-check.discover", status: found.ready ? "PASS" : "FAIL", detail: found.ready ? "Find with my key lists the squadron" : `Not listed: ${found.errorText ?? "unknown"}` });
      } catch (e) {
        const msg = redactText(e instanceof Error ? e.message.split("\n")[0]! : String(e), secrets);
        steps.push({ name: "list-check.discover", status: "FAIL", detail: msg });
      }
    }

    // Step 3: the book as S04 leaves it after the create, then a full page load of S03.
    await page.evaluate(
      ([key, value]) => window.localStorage.setItem(key as string, value as string),
      [LIST_CHECK_BOOK_KEY, createdSquadronBook(multisig, config.listSignature, Date.now())],
    );
    await page.goto(`${config.baseUrl}/squadrons`, { waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
    await waitRow("row");

    // Step 4: and again after a full reload.
    await page.reload({ waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
    await waitRow("row-reload");
  } finally {
    await session.close();
  }

  const walletRequests = session.wallet.requests;
  const signed = walletRequests.length > 0 || sendTxRequests.length > 0;
  steps.push({
    name: "list-check.read-only",
    status: signed ? "FAIL" : "PASS",
    detail: `walletRequests=${walletRequests.length} sendTransaction=${sendTxRequests.length}`,
  });
  const failedReads = reads.filter((r) => r.error !== undefined);
  siteObserved.readsSummary = {
    total: reads.length,
    failed: failedReads.length,
    byMethod: reads.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.method]: (acc[r.method] ?? 0) + 1 }), {}),
    firstErrors: failedReads.slice(0, 10),
    squadronAccount: reads.filter((r) => r.watched?.[multisig] !== undefined).map((r) => `${r.screen} ${r.host} ${r.method} ${r.watched![multisig]} slot=${String(r.slot)}`).slice(0, 20),
  };
  siteObserved.reads = reads;
  const passed = steps.filter((s) => s.status === "PASS").length;
  return {
    format: "opensquadron-web-int-report-v1",
    mode: "list-check",
    status: steps.every((s) => s.status !== "FAIL") ? "PASS" : "FAIL",
    baseUrl: config.baseUrl,
    multisig,
    run: 1,
    stepsPassed: passed,
    stepsTotal: steps.length,
    signatures: [],
    chain: chainObserved,
    site: siteObserved,
    walletRequests,
    sendTransactionRequests: sendTxRequests,
    steps,
    defects,
    screenshots,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

export async function runDriver(config: DriverConfig): Promise<DriverReport> {
  const secrets = secretStringsFrom(config);
  mkdirSync(config.outDir, { recursive: true });
  const executablePath = process.env.CHROME || process.env.CHROME_PATH || undefined;
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ["--no-sandbox"],
  });

  try {
    let report: DriverReport;
    if (config.mode === "read") {
      report = await runReadMode(browser, config, secrets);
    } else if (config.mode === "dry") {
      report = await runDryMode(browser, config, secrets);
    } else if (config.mode === "create-dry") {
      report = await runCreateDryMode(browser, config, secrets);
    } else if (config.mode === "create-live") {
      report = await runCreateLiveMode(browser, config, secrets);
    } else if (config.mode === "list-check") {
      report = await runListCheckMode(browser, config, secrets);
    } else {
      report = await runLiveMode(browser, config, secrets);
    }

    const sanitized = redactDeep(report, secrets);
    const reportPath = join(config.outDir, `report-${config.mode}.json`);
    writeFileSync(reportPath, stringifyJsonReport(sanitized), "utf8");
    return sanitized;
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  let config: DriverConfig;
  try {
    config = parseArgs(process.argv.slice(2), process.env);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`STOP: ${msg}`);
    console.log("RESULT status=FAIL mode=unknown run=0 steps=0/0 signatures=0");
    process.exitCode = 2;
    return;
  }

  const secrets = secretStringsFrom(config);
  try {
    const report = await runDriver(config);
    for (const s of report.steps) {
      logLine(`step ${s.name}: ${s.status} — ${s.detail}`, secrets);
    }
    if (report.defects.length > 0) {
      logLine(`defects recorded: ${report.defects.length}`, secrets);
      for (const d of report.defects) {
        logLine(`DEFECT [${d.screen}] (${d.kind})${d.request ? ` ${d.request}` : ""}: ${d.message}`, secrets);
      }
    }
    console.log(
      `RESULT status=${report.status} mode=${report.mode} run=${report.run} steps=${report.stepsPassed}/${report.stepsTotal} signatures=${report.signatures.length}`,
    );
    process.exitCode = report.status === "PASS" ? 0 : 1;
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    console.error(`STOP: ${msg}`);
    console.log(`RESULT status=FAIL mode=${config.mode} run=0 steps=0/0 signatures=0`);
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main();
}
