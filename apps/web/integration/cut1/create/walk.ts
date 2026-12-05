/**
 * Playwright walks for `--mode create-dry` and `--mode create-live`.
 *
 * Security invariants:
 * - Cloudflare Access headers are injected ONLY on same-origin requests to `baseOrigin`.
 * - Playwright tracing is never enabled so request headers are never written to trace archives.
 * - Private keys (`create-live` only) remain strictly in Node and never enter browser code.
 * - Every report and journal is redacted before output or persistence.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import type { Address, U64 } from "@opensquadron/contracts";
import { fromRaw } from "@opensquadron/risk";
import { formatLamportsToSol } from "../caps.ts";
import { createCut1Rpc } from "../chain.ts";
import {
  DEFAULT_RPC_SECONDARY,
  extractRpcMethods,
  redactText,
  REHEARSAL_SQUADRON,
  shouldAttachAccessHeaders,
} from "../config.ts";
import type { DriverConfig } from "../config.ts";
import type { DriverReport, RpcProxyStats, SiteDefect, StepOutcome } from "../driver.ts";
import { loadKeypairFromFile } from "../wallet-guard.ts";
import {
  checkBlockhashValidOnBoth,
  readAndVerifyCreatedMultisig,
  readVerifiedCreatorBalance,
  readVerifiedMultisigRent,
  readVerifiedProgramConfig,
} from "./chain.ts";
import {
  openOrCreateCreateJournal,
  planCreateResume,
  recordCreateBeforeSign,
  recordCreateConfirmed,
  recordCreateFailed,
  recordCreateSigned,
  saveCreateJournalAtomic,
} from "./journal.ts";
import {
  attachCreateWalletToPage,
  BASE_FEE_PER_SIG_LAMPORTS,
  CREATE_HARD_MAX_LAMPORTS,
  createGuardedCreateWalletController,
  CreateWalletGuardError,
} from "./verify.ts";
import type {
  CreateVerificationPass,
  CreateWalletBehavior,
  ExpectedCreateMember,
  GuardedCreateWalletHandle,
} from "./verify.ts";

const TARGET_THRESHOLD = 2;
const TARGET_TIMELOCK_SEC = 60;

interface CreatePageSession {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly wallet: GuardedCreateWalletHandle;
  setScreen(name: string): void;
  rpcProxyStats(): RpcProxyStats;
  close(): Promise<void>;
}

function logLine(msg: string, secrets: readonly string[]): void {
  console.log(`[${new Date().toISOString()}] ${redactText(msg, secrets)}`);
}

function normalizeSpace(text: string | null | undefined): string {
  return (text ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

function hasCustomRpcConfig(config: DriverConfig): boolean {
  const defaultPrimary = `${config.baseOrigin}/v1/rpc`;
  return config.rpcPrimary !== defaultPrimary || config.rpcSecondary !== DEFAULT_RPC_SECONDARY;
}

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

async function holdCreateButton(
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
      if ((await button.count()) === 0) break;
      const phase = await button.getAttribute("data-phase").catch(() => null);
      if (phase === "done") break;
      const disabled = await button.isDisabled().catch(() => true);
      if (disabled) break;
      await page.waitForTimeout(100);
    }
  } finally {
    await page.mouse.up();
  }
}

async function createCreateSession(
  browser: Browser,
  config: DriverConfig,
  behavior: CreateWalletBehavior,
  walletName: string,
  defects: SiteDefect[],
  sendTxRequests: string[],
  secrets: readonly string[],
): Promise<CreatePageSession> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
  });

  let currentScreen = "boot";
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
    defects.push({ screen: currentScreen, kind: "pageerror", message: redactText(err.message, secrets) });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      defects.push({ screen: currentScreen, kind: "console", message: redactText(msg.text(), secrets) });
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
        snippet = redactText((await res.text()).replace(/\s+/g, " ").trim().slice(0, 220), secrets);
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
        // ignore unreadable bodies
      }
    }
  });

  const wallet = createGuardedCreateWalletController(behavior, walletName);
  await attachCreateWalletToPage(page, wallet, { autoConnect: true });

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
    async close() {
      await context.close();
    },
  };
}

/** Reads key-value rows from S04's SignSheet `<dl data-testid="s04-sign-summary">`. */
async function readSignSheetSummary(page: Page): Promise<{
  readonly metaAddress: string;
  readonly rows: Record<string, string>;
}> {
  const metaLoc = page.locator('[data-testid="s04-sign"] .os-sheet__meta');
  const metaAddress = (await metaLoc.count()) > 0 ? normalizeSpace(await metaLoc.first().textContent()) : "";
  const rows = await page.getByTestId("s04-sign-summary").evaluate((dl) => {
    const out: Record<string, string> = {};
    const dts = dl.querySelectorAll("dt");
    const dds = dl.querySelectorAll("dd");
    for (let i = 0; i < Math.min(dts.length, dds.length); i++) {
      const k = (dts[i]?.textContent ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
      const v = (dds[i]?.textContent ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
      if (k) out[k] = v;
    }
    return out;
  });
  return { metaAddress, rows };
}

/** Opens S04 from S03, waits for creation fee, fills 2-member 2-of-2 60s Vault-0 form, and opens SignSheet. */
async function openS04AndPrepareSignSheet(params: {
  readonly session: CreatePageSession;
  readonly config: DriverConfig;
  readonly member2: Address;
  readonly expectedFeeSol: string;
  readonly shotPrefix: string;
  readonly screenshots: string[];
}): Promise<{
  readonly formFeeText: string;
  readonly formThreshold: string;
  readonly healthSummary: string;
  readonly sheetMetaAddress: string;
  readonly sheetRows: Record<string, string>;
}> {
  const { session, config, member2, expectedFeeSol, shotPrefix, screenshots } = params;
  const { page } = session;

  // 1. Open S03 Squadrons and navigate into S04 through "Add squadron" -> "Create a new squadron".
  session.setScreen("S03-to-S04");
  await page.goto(`${config.baseUrl}/squadrons`, { waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
  await page.getByTestId("s03").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
  await applyConnectionSettingsInUi(page, config);

  const addBtn = page.getByTestId("s03-add");
  await addBtn.waitFor({ state: "visible", timeout: config.stepTimeoutMs });
  await addBtn.click();
  await page.getByTestId("s03-add-sheet").waitFor({ state: "visible", timeout: 10_000 });
  const createLink = page.getByTestId("s03-create");
  await createLink.waitFor({ state: "visible", timeout: 10_000 });
  session.setScreen("S04-create");
  await createLink.click();

  await page.getByTestId("s04").waitFor({ state: "visible", timeout: config.stepTimeoutMs });

  // Wait for creation fee read from chain on both endpoints.
  const feeWait = await waitForSelectorOrError(
    page,
    '[data-testid="s04-fee"][data-state="ready"]',
    ['[data-testid="s04-error"]', '[data-testid="s04-stop"]'],
    config.stepTimeoutMs,
  );
  if (!feeWait.ready) {
    await takeShot(page, config.outDir, `${shotPrefix}-s04-fee-error`, screenshots);
    throw new Error(`S04 creation fee did not load: ${feeWait.errorText ?? "unknown"}`);
  }
  const formFeeText = normalizeSpace(await page.getByTestId("s04-fee").textContent());
  const wantFeeDisplay = `${expectedFeeSol} SOL`;
  if (!formFeeText.includes(wantFeeDisplay)) {
    throw new Error(`S04 form fee "${formFeeText}" did not match chain creation fee "${wantFeeDisplay}"`);
  }

  // Fill optional local name if provided.
  if (config.createName) {
    await page.getByTestId("s04-name").fill(config.createName);
  }

  // Fill member 2 and ensure all Propose / Vote / Execute chips are enabled for both members.
  await page.getByTestId("s04-member-2-address").fill(member2);
  for (const n of [1, 2]) {
    for (const perm of ["propose", "vote", "execute"] as const) {
      const chip = page.getByTestId(`s04-member-${n}-${perm}`);
      const pressed = await chip.getAttribute("aria-pressed");
      if (pressed !== "true") {
        await chip.click();
      }
      const after = await chip.getAttribute("aria-pressed");
      if (after !== "true") {
        throw new Error(`Member ${n} permission "${perm}" could not be enabled`);
      }
    }
  }

  // Ensure threshold is 2 of 2.
  const formThreshold = normalizeSpace(await page.getByTestId("s04-threshold-value").textContent());
  if (formThreshold !== "2 of 2") {
    throw new Error(`Expected threshold "2 of 2", got "${formThreshold}"`);
  }

  // Select 60 s time lock ("1 min" preset).
  await page.getByTestId("s04-timelock-60").click();
  const lockChecked = await page.getByTestId("s04-timelock-60").getAttribute("aria-checked");
  if (lockChecked !== "true") {
    throw new Error("Could not select 1 min (60 s) time lock");
  }

  // Ensure Vault 0 rent collector is selected.
  const rentChecked = await page.getByTestId("s04-rent-collector-vault0").getAttribute("aria-checked");
  if (rentChecked !== "true") {
    await page.getByTestId("s04-rent-collector-vault0").click();
  }

  const healthSummary = normalizeSpace(await page.getByTestId("s04-health-summary").textContent());
  if (!healthSummary.includes("5 of 5 checks pass")) {
    throw new Error(`Unexpected health preview for 2-of-2 60s Vault-0 squadron: "${healthSummary}"`);
  }

  await takeShot(page, config.outDir, `${shotPrefix}-s04-filled`, screenshots);

  // Open SignSheet and wait for device build + verifyPrepared to unlock HoldCreate.
  const createBtn = page.getByTestId("s04-create");
  if (await createBtn.isDisabled()) {
    throw new Error("Create squadron button remained disabled after filling valid 2-member form");
  }
  session.setScreen("S04-sign-sheet");
  await createBtn.click();
  await page.getByTestId("s04-sign").waitFor({ state: "visible", timeout: 15_000 });

  const holdWait = await waitForSelectorOrError(
    page,
    '[data-testid="s04-hold"]:not([disabled])',
    ['[data-testid="s04-sign-stopped"]', '[data-testid="s04-sign-failed"]'],
    config.stepTimeoutMs,
  );
  if (!holdWait.ready) {
    await takeShot(page, config.outDir, `${shotPrefix}-s04-sign-stopped`, screenshots);
    throw new Error(`S04 sign sheet did not reach hold state: ${holdWait.errorText ?? "unknown"}`);
  }

  const { metaAddress: sheetMetaAddress, rows: sheetRows } = await readSignSheetSummary(page);
  await takeShot(page, config.outDir, `${shotPrefix}-s04-sign-ready`, screenshots);

  // Compare every figure on SignSheet against entered values and chain creation fee.
  const mismatches: string[] = [];
  if (sheetRows.Members !== "2 members") mismatches.push(`Members="${String(sheetRows.Members)}" !== "2 members"`);
  if (sheetRows.Threshold !== "2 of 2") mismatches.push(`Threshold="${String(sheetRows.Threshold)}" !== "2 of 2"`);
  if (sheetRows["Time lock"] !== "1 min") mismatches.push(`Time lock="${String(sheetRows["Time lock"])}" !== "1 min"`);
  if (sheetRows["Rent collector"] !== "Vault 0") {
    mismatches.push(`Rent collector="${String(sheetRows["Rent collector"])}" !== "Vault 0"`);
  }
  if (sheetRows["Creation fee"] !== wantFeeDisplay) {
    mismatches.push(`Creation fee="${String(sheetRows["Creation fee"])}" !== "${wantFeeDisplay}"`);
  }
  if (!sheetMetaAddress) {
    mismatches.push("SignSheet header did not show derived multisig address");
  }
  if (mismatches.length > 0) {
    throw new Error(`SignSheet summary mismatch: ${mismatches.join("; ")}`);
  }

  return { formFeeText, formThreshold, healthSummary, sheetMetaAddress, sheetRows };
}

// ---- CREATE-DRY MODE ----

export async function runCreateDryMode(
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

  // Choose stub creator and second member (zero secret keys).
  // `packages/squads/src/create/prepare.ts` requires an existing funded creator account on chain,
  // so default `create-dry` checks both: (a) an ephemeral 0-SOL pubkey stops cleanly with the
  // unfunded message, and (b) a funded read-only pubkey (no secret key, dry-refuse stub) walks
  // all the way through `solana:signTransaction`, wire decode, refusal, and retry.
  const member2 = config.createMember ?? REHEARSAL_SQUADRON.voter2;
  const fallbackFundedCreator =
    config.member1Pubkey === member2 ? REHEARSAL_SQUADRON.voter2 : config.member1Pubkey;
  const creator = config.createCreator ?? fallbackFundedCreator;
  const ephemeralUnfunded = Keypair.generate().publicKey.toBase58();

  // Step 1: Read ProgramConfig (treasury + creation fee) and 2-member Multisig rent on BOTH endpoints.
  let programConfig: Awaited<ReturnType<typeof readVerifiedProgramConfig>>;
  let rentInfo: Awaited<ReturnType<typeof readVerifiedMultisigRent>>;
  try {
    logLine(`create-dry: reading ProgramConfig and rent from ${config.rpcPrimary} and ${config.rpcSecondary}`, secrets);
    [programConfig, rentInfo] = await Promise.all([
      readVerifiedProgramConfig(rpc),
      readVerifiedMultisigRent({
        rpcPrimary: config.rpcPrimary,
        rpcSecondary: config.rpcSecondary,
        accessHeaders: config.accessHeaders,
        baseOrigin: config.baseOrigin,
        memberCount: 2,
      }),
    ]);
    const estimatedTotalLamports = (
      BigInt(rentInfo.rentLamports) +
      BigInt(programConfig.creationFeeLamports) +
      2n * BASE_FEE_PER_SIG_LAMPORTS
    ).toString();
    steps.push({
      name: "create-dry.chain",
      status: "PASS",
      detail:
        `treasury=${programConfig.treasury} creationFee=${programConfig.creationFeeSol} SOL ` +
        `rent(${rentInfo.accountBytes}B)=${rentInfo.rentSol} SOL estTotal=${formatLamportsToSol(estimatedTotalLamports)} SOL`,
    });
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    steps.push({ name: "create-dry.chain", status: "FAIL", detail: msg });
    return {
      format: "opensquadron-web-int-report-v1",
      mode: "create-dry",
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

  const expectedMembers: ExpectedCreateMember[] = [
    { key: creator, initiate: true, vote: true, execute: true },
    { key: member2, initiate: true, vote: true, execute: true },
  ];

  // Step 1b (default settings): verify an unfunded ephemeral key stops cleanly with the unfunded message.
  if (!config.createCreator) {
    const unfundedSession = await createCreateSession(
      browser,
      config,
      { kind: "dry-refuse", publicKey: ephemeralUnfunded },
      "Ephemeral Unfunded Stub",
      defects,
      sendTxRequests,
      secrets,
    );
    try {
      const up = unfundedSession.page;
      unfundedSession.setScreen("S03-to-S04-ephemeral");
      await up.goto(`${config.baseUrl}/squadrons`, { waitUntil: "domcontentloaded", timeout: config.stepTimeoutMs });
      await up.getByTestId("s03").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      await applyConnectionSettingsInUi(up, config);
      await up.getByTestId("s03-add").click();
      await up.getByTestId("s03-add-sheet").waitFor({ state: "visible", timeout: 10_000 });
      unfundedSession.setScreen("S04-create-ephemeral");
      await up.getByTestId("s03-create").click();
      await up.getByTestId("s04").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
      const feeWait = await waitForSelectorOrError(
        up,
        '[data-testid="s04-fee"][data-state="ready"]',
        ['[data-testid="s04-error"]', '[data-testid="s04-stop"]'],
        config.stepTimeoutMs,
      );
      if (!feeWait.ready) {
        throw new Error(`S04 creation fee did not load for ephemeral key: ${feeWait.errorText ?? "unknown"}`);
      }
      await up.getByTestId("s04-member-2-address").fill(member2);
      await up.getByTestId("s04-timelock-60").click();
      await up.getByTestId("s04-create").click();
      await up.getByTestId("s04-sign").waitFor({ state: "visible", timeout: 15_000 });
      const stoppedWait = await waitForSelectorOrError(
        up,
        '[data-testid="s04-sign-stopped"]',
        ['[data-testid="s04-hold"]'],
        config.stepTimeoutMs,
      );
      if (!stoppedWait.ready) {
        throw new Error("Expected unfunded ephemeral key to stop in SignSheet before HoldCreate");
      }
      const stopMsg = normalizeSpace(await up.getByTestId("s04-sign-stopped").textContent());
      siteObserved.ephemeralUnfunded = { key: ephemeralUnfunded, stopMessage: stopMsg };
      if (!/cannot pay the creation fee/i.test(stopMsg)) {
        throw new Error(`Unfunded ephemeral key showed "${stopMsg}" instead of unfunded stop message`);
      }
      steps.push({
        name: "create-dry.unfunded-stop",
        status: "PASS",
        detail: `Ephemeral 0-SOL key ${ephemeralUnfunded.slice(0, 4)}…${ephemeralUnfunded.slice(-4)} stopped cleanly: "${stopMsg}"`,
      });
    } catch (e) {
      const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
      defects.push({ screen: "S04-create-ephemeral", kind: "ui", message: msg });
      steps.push({ name: "create-dry.unfunded-stop", status: "FAIL", detail: msg });
    } finally {
      await unfundedSession.close();
    }
  }

  const walletName = "Create Dry Stub";
  const session = await createCreateSession(
    browser,
    config,
    {
      kind: "dry-refuse",
      publicKey: creator,
      checkBlockhash: (blockhash) =>
        checkBlockhashValidOnBoth({
          rpcPrimary: config.rpcPrimary,
          rpcSecondary: config.rpcSecondary,
          accessHeaders: config.accessHeaders,
          baseOrigin: config.baseOrigin,
          blockhash,
        }),
    },
    walletName,
    defects,
    sendTxRequests,
    secrets,
  );

  const { page, wallet } = session;
  let derivedMultisig: Address = config.multisig;

  try {
    // Step 2: Open S04 from S03, fill 2-member 2-of-2 60s Vault-0 form, open SignSheet.
    const prepared = await openS04AndPrepareSignSheet({
      session,
      config,
      member2,
      expectedFeeSol: programConfig.creationFeeSol,
      shotPrefix: "create-dry",
      screenshots,
    });
    siteObserved.form = {
      feeText: prepared.formFeeText,
      threshold: prepared.formThreshold,
      healthSummary: prepared.healthSummary,
    };
    siteObserved.signSheet = {
      metaAddress: prepared.sheetMetaAddress,
      rows: prepared.sheetRows,
    };
    steps.push({
      name: "create-dry.prepare",
      status: "PASS",
      detail:
        `S04 opened via S03, SignSheet ready: meta=${prepared.sheetMetaAddress} ` +
        `members="${prepared.sheetRows.Members}" threshold="${prepared.sheetRows.Threshold}" ` +
        `lock="${prepared.sheetRows["Time lock"]}" rent="${prepared.sheetRows["Rent collector"]}" ` +
        `fee="${prepared.sheetRows["Creation fee"]}"`,
    });

    // Step 3: Arm dry-refuse wallet verifier, hold to create, decode & verify exact wire tx, refuse sign.
    wallet.setExpected({
      creator,
      members: expectedMembers,
      threshold: TARGET_THRESHOLD,
      timeLockSec: TARGET_TIMELOCK_SEC,
      rentCollector: "vault0",
      programConfig: {
        treasury: programConfig.treasury,
        creationFeeLamports: programConfig.creationFeeLamports,
      },
      multisigRentLamports: rentInfo.rentLamports,
      maxLamports: config.caps.maxLamports,
      maxPriorityFeeLamports: config.caps.maxPriorityFeeLamports,
      shownMultisigShort: prepared.sheetMetaAddress,
    });

    await holdCreateButton(page, "s04-hold", { timeoutMs: config.stepTimeoutMs });

    // Wait for "not signed" state.
    await page.getByTestId("s04-sign-failed").waitFor({ state: "visible", timeout: 15_000 });
    const failedText = normalizeSpace(await page.getByTestId("s04-sign-failed").textContent());
    await takeShot(page, config.outDir, "create-dry-after-refuse", screenshots);
    siteObserved.afterRefuse = { failedText };

    const req = wallet.requests[0];
    if (!req) {
      throw new Error("Hold completed but site never invoked solana:signTransaction on the stub wallet");
    }
    if (!req.verification.ok) {
      defects.push({
        screen: "S04-sign-sheet",
        kind: "mismatch",
        message: `Create wire verifier refused transaction: ${req.verification.code}: ${req.verification.reason}`,
      });
      steps.push({
        name: "create-dry.decode-check",
        status: "FAIL",
        detail: `${req.verification.code}: ${req.verification.reason}`,
      });
    } else if (req.signed) {
      throw new Error("SAFETY VIOLATION: dry-refuse create wallet produced a signature");
    } else {
      const v = req.verification;
      derivedMultisig = v.multisig;
      comparisons.createDry = {
        screen: {
          metaAddress: prepared.sheetMetaAddress,
          members: prepared.sheetRows.Members,
          threshold: prepared.sheetRows.Threshold,
          timeLock: prepared.sheetRows["Time lock"],
          rentCollector: prepared.sheetRows["Rent collector"],
          creationFee: prepared.sheetRows["Creation fee"],
          showsAccountRent: false,
        },
        chainAndWire: {
          multisig: v.multisig,
          createKey: v.createKey,
          vault0: v.vault0,
          feePayer: v.feePayer,
          treasury: v.treasury,
          members: v.members,
          threshold: v.threshold,
          timeLockSec: v.timeLockSec,
          configAuthority: v.configAuthority,
          rentCollector: v.rentCollector,
          recentBlockhash: v.recentBlockhash,
          blockhashConfirmedOnBoth: v.blockhashConfirmedOnBoth,
          computeBudgetCount: v.computeBudgetCount,
          priorityFeeLamports: v.priorityFeeLamports,
          creationFeeLamports: v.creationFeeLamports,
          creationFeeSol: fromRaw(v.creationFeeLamports, 9),
          multisigRentLamports: v.multisigRentLamports,
          multisigRentSol: fromRaw(v.multisigRentLamports, 9),
          baseFeeLamports: v.baseFeeLamports,
          totalEstimatedLamports: v.totalEstimatedLamports,
          totalEstimatedSol: v.totalEstimatedSol,
        },
      };
      steps.push({
        name: "create-dry.decode-check",
        status: "PASS",
        detail:
          `Verified & refused: multisig=${v.multisig} createKey=${v.createKey} ` +
          `threshold=${v.threshold} lock=${v.timeLockSec}s treasury=${v.treasury} ` +
          `fee=${fromRaw(v.creationFeeLamports, 9)} SOL rent=${fromRaw(v.multisigRentLamports, 9)} SOL ` +
          `estTotal=${v.totalEstimatedSol} SOL blockhashBoth=${String(v.blockhashConfirmedOnBoth)} size=${v.size}B`,
      });
    }

    // Step 4: Verify "not signed" state and that a second attempt is possible ("Try again" -> hold ready).
    const notSignedOk = failedText.includes("did not sign");
    if (!notSignedOk) {
      throw new Error(`Expected "did not sign" message after wallet refusal, got "${failedText}"`);
    }
    const retryBtn = page.getByTestId("s04-sign-retry");
    await retryBtn.waitFor({ state: "visible", timeout: 10_000 });
    await retryBtn.click();
    const retryHoldWait = await waitForSelectorOrError(
      page,
      '[data-testid="s04-hold"]:not([disabled])',
      ['[data-testid="s04-sign-stopped"]', '[data-testid="s04-sign-failed"]'],
      config.stepTimeoutMs,
    );
    if (!retryHoldWait.ready) {
      await takeShot(page, config.outDir, "create-dry-retry-failed", screenshots);
      throw new Error(`Second attempt after refusal did not become ready: ${retryHoldWait.errorText ?? "unknown"}`);
    }
    const retryMeta = normalizeSpace(await page.locator('[data-testid="s04-sign"] .os-sheet__meta').first().textContent());
    await takeShot(page, config.outDir, "create-dry-retry-ready", screenshots);
    siteObserved.retry = { metaAddress: retryMeta };
    steps.push({
      name: "create-dry.refuse-and-retry",
      status: "PASS",
      detail: `Showed "${failedText}", Try again rebuilt and unlocked hold (new meta=${retryMeta})`,
    });

    // Step 5: Confirm 0 signatures and 0 sendTransaction RPC requests.
    const zeroSends = sendTxRequests.length === 0 && wallet.requests.every((r) => !r.signed);
    steps.push({
      name: "create-dry.no-broadcast",
      status: zeroSends ? "PASS" : "FAIL",
      detail: zeroSends
        ? "Confirmed 0 signatures produced and 0 sendTransaction RPC requests sent"
        : `Unexpected broadcast: sendTxRequests=${sendTxRequests.length}`,
    });
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    defects.push({ screen: "S04-create-dry", kind: "ui", message: msg });
    await takeShot(page, config.outDir, "create-dry-error", screenshots);
    steps.push({ name: "create-dry.flow", status: "FAIL", detail: msg });
  } finally {
    await session.close();
  }

  const rpcProxyStats = session.rpcProxyStats();
  logLine(
    `create-dry: /v1/rpc total=${rpcProxyStats.totalHttpRequests} http (${rpcProxyStats.totalRpcCalls} rpc) methods=${JSON.stringify(rpcProxyStats.byMethod)}`,
    secrets,
  );

  const stepsPassed = steps.filter((s) => s.status === "PASS").length;
  const allOk =
    stepsPassed === steps.length &&
    steps.length >= 5 &&
    sendTxRequests.length === 0 &&
    defects.length === 0;

  return {
    format: "opensquadron-web-int-report-v1",
    mode: "create-dry",
    status: allOk ? "PASS" : "FAIL",
    baseUrl: config.baseUrl,
    multisig: derivedMultisig,
    run: 1,
    stepsPassed,
    stepsTotal: steps.length,
    signatures: [],
    chain: {
      creator,
      member2,
      programConfig,
      rentInfo,
    },
    site: siteObserved,
    comparisons,
    rpcProxyStats,
    walletRequests: [],
    sendTransactionRequests: sendTxRequests,
    steps,
    defects,
    screenshots,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

// ---- CREATE-LIVE MODE (operator-only; real funds) ----

export async function runCreateLiveMode(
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

  if (!config.understandRealFunds || !config.journalPath || !config.keyFiles?.member1KeyFile || !config.createMember) {
    throw new Error("create-live requires --i-understand-real-funds, --max-lamports, --journal, --create-member, and OSQ_MEMBER1_KEY_FILE");
  }
  if (BigInt(config.caps.maxLamports) > BigInt(CREATE_HARD_MAX_LAMPORTS)) {
    throw new Error(`--max-lamports ${config.caps.maxLamports} exceeds hard ceiling ${CREATE_HARD_MAX_LAMPORTS}`);
  }

  const creatorKeypair = loadKeypairFromFile(config.keyFiles.member1KeyFile, "member1");
  const creator = creatorKeypair.publicKey.toBase58();
  const member2 = config.createMember;
  if (creator === member2) {
    throw new Error(`Creator key ${creator} and --create-member ${member2} must be distinct`);
  }

  const rpc = createCut1Rpc(config.rpcPrimary, config.rpcSecondary, config.accessHeaders, config.baseOrigin);
  const { journal, resumed } = openOrCreateCreateJournal(
    config.journalPath,
    {
      baseUrl: config.baseUrl,
      creator,
      member2,
      threshold: TARGET_THRESHOLD,
      timeLockSec: TARGET_TIMELOCK_SEC,
      maxLamports: config.caps.maxLamports,
    },
    secrets,
  );
  logLine(
    `create-live: ${resumed ? "resuming" : "starting"} journal=${config.journalPath} creator=${creator} member2=${member2} maxLamports=${config.caps.maxLamports}`,
    secrets,
  );

  const expectedMembers: ExpectedCreateMember[] = [
    { key: creator, initiate: true, vote: true, execute: true },
    { key: member2, initiate: true, vote: true, execute: true },
  ];

  let createdMultisig: Address = journal.createStep?.multisig ?? config.multisig;
  let createdCreateKey: Address | undefined = journal.createStep?.createKey;
  let createdSig: string | undefined = journal.createStep?.signature;
  let creatorLamportsBefore: U64 = journal.preflight?.creatorLamportsBefore ?? "0";

  try {
    // Step 1: Two-endpoint preflight (ProgramConfig, Multisig rent, creator balance, caps).
    const [programConfig, rentInfo, creatorBal] = await Promise.all([
      readVerifiedProgramConfig(rpc),
      readVerifiedMultisigRent({
        rpcPrimary: config.rpcPrimary,
        rpcSecondary: config.rpcSecondary,
        accessHeaders: config.accessHeaders,
        baseOrigin: config.baseOrigin,
        memberCount: 2,
      }),
      readVerifiedCreatorBalance(rpc, creator),
    ]);
    const estimatedLamports =
      BigInt(rentInfo.rentLamports) +
      BigInt(programConfig.creationFeeLamports) +
      2n * BASE_FEE_PER_SIG_LAMPORTS +
      BigInt(config.caps.maxPriorityFeeLamports);
    if (estimatedLamports > BigInt(config.caps.maxLamports)) {
      throw new Error(
        `FEE_CAP_EXCEEDED: estimated creation cost ${estimatedLamports.toString()} lamports exceeds --max-lamports ${config.caps.maxLamports}`,
      );
    }
    if (!journal.preflight) {
      if (!creatorBal.exists || BigInt(creatorBal.lamports) < estimatedLamports) {
        throw new Error(
          `PREFLIGHT_INSUFFICIENT_CREATOR_SOL: creator ${creator} has ${creatorBal.lamports} lamports, needs at least ${estimatedLamports.toString()}`,
        );
      }
      creatorLamportsBefore = creatorBal.lamports;
      journal.preflight = {
        creatorLamportsBefore: creatorBal.lamports,
        creationFeeLamports: programConfig.creationFeeLamports,
        multisigRentLamports: rentInfo.rentLamports,
        treasury: programConfig.treasury,
        endpoints: programConfig.endpoints,
        verifiedAt: new Date().toISOString(),
      };
      saveCreateJournalAtomic(config.journalPath, journal, secrets);
    }
    steps.push({
      name: "create-live.preflight",
      status: "PASS",
      detail:
        `creatorSOL=${formatLamportsToSol(creatorLamportsBefore)} creationFee=${programConfig.creationFeeSol} SOL ` +
        `rent=${rentInfo.rentSol} SOL maxEst=${formatLamportsToSol(estimatedLamports.toString())} SOL cap=${formatLamportsToSol(config.caps.maxLamports)} SOL`,
    });

    // Step 2: Check journal resume plan (never-twice rule).
    const resume = planCreateResume(journal);
    let verifiedTx: CreateVerificationPass | null = null;

    if (resume.action === "skip") {
      createdMultisig = resume.step.multisig!;
      createdCreateKey = resume.step.createKey;
      createdSig = resume.step.signature;
      steps.push({
        name: "create-live.sign-and-land",
        status: "PASS",
        detail: `Resumed confirmed create from journal: multisig=${createdMultisig} sig=${String(createdSig ?? "")}`,
      });
    } else if (resume.action === "reconcile") {
      const pendingMultisig = resume.step.multisig;
      const pendingCreateKey = resume.step.createKey;
      if (pendingMultisig && pendingCreateKey) {
        try {
          await readAndVerifyCreatedMultisig(rpc, {
            multisig: pendingMultisig,
            createKey: pendingCreateKey,
            members: expectedMembers,
            threshold: TARGET_THRESHOLD,
            timeLockSec: TARGET_TIMELOCK_SEC,
            rentCollector: "vault0",
          });
          createdMultisig = pendingMultisig;
          createdCreateKey = pendingCreateKey;
          createdSig = resume.step.signature;
          recordCreateConfirmed(
            config.journalPath,
            journal,
            { multisig: createdMultisig, createKey: createdCreateKey, ...(createdSig ? { signature: createdSig } : {}) },
            secrets,
          );
          steps.push({
            name: "create-live.sign-and-land",
            status: "PASS",
            detail: `Reconciled landed multisig ${createdMultisig} from prior pending journal step`,
          });
        } catch {
          throw new Error(
            `AMBIGUOUS_PENDING_STEP: prior create step (${resume.step.status}) for multisig=${pendingMultisig} sig=${String(resume.step.signature ?? "none")} is not confirmed on chain; inspect before starting a new journal`,
          );
        }
      } else {
        throw new Error(
          `AMBIGUOUS_PENDING_STEP: prior create step (${resume.step.status}) lacks multisig/createKey; inspect before starting a new journal`,
        );
      }
    } else {
      // Fresh create walk through the deployed web app.
      const session = await createCreateSession(
        browser,
        config,
        {
          kind: "live-guarded",
          signer: creatorKeypair,
          checkBlockhash: (blockhash) =>
            checkBlockhashValidOnBoth({
              rpcPrimary: config.rpcPrimary,
              rpcSecondary: config.rpcSecondary,
              accessHeaders: config.accessHeaders,
              baseOrigin: config.baseOrigin,
              blockhash,
            }),
          beforeSign: (v) => {
            verifiedTx = v;
            createdMultisig = v.multisig;
            createdCreateKey = v.createKey;
            recordCreateBeforeSign(
              config.journalPath!,
              journal,
              {
                createKey: v.createKey,
                multisig: v.multisig,
                vault0: v.vault0,
                messageHash: v.messageHash,
                recentBlockhash: v.recentBlockhash,
                estimatedLamports: v.totalEstimatedLamports,
              },
              secrets,
            );
          },
          afterSign: (v, signature) => {
            createdSig = signature;
            recordCreateSigned(
              config.journalPath!,
              journal,
              {
                createKey: v.createKey,
                multisig: v.multisig,
                vault0: v.vault0,
                messageHash: v.messageHash,
                signature,
              },
              secrets,
            );
          },
        },
        "Operator Member 1",
        defects,
        sendTxRequests,
        secrets,
      );

      try {
        const prepared = await openS04AndPrepareSignSheet({
          session,
          config,
          member2,
          expectedFeeSol: programConfig.creationFeeSol,
          shotPrefix: "create-live",
          screenshots,
        });
        siteObserved.signSheet = { metaAddress: prepared.sheetMetaAddress, rows: prepared.sheetRows };

        session.wallet.setExpected({
          creator,
          members: expectedMembers,
          threshold: TARGET_THRESHOLD,
          timeLockSec: TARGET_TIMELOCK_SEC,
          rentCollector: "vault0",
          programConfig: {
            treasury: programConfig.treasury,
            creationFeeLamports: programConfig.creationFeeLamports,
          },
          multisigRentLamports: rentInfo.rentLamports,
          maxLamports: config.caps.maxLamports,
          maxPriorityFeeLamports: config.caps.maxPriorityFeeLamports,
          shownMultisigShort: prepared.sheetMetaAddress,
        });

        await holdCreateButton(session.page, "s04-hold", { timeoutMs: config.stepTimeoutMs });

        const confirmWaitMs = Math.max(config.stepTimeoutMs, 150_000);
        const landed = await waitForSelectorOrError(
          session.page,
          '[data-testid="s04-result"]',
          ['[data-testid="s04-sign-failed"]', '[data-testid="s04-sign-stopped"]'],
          confirmWaitMs,
        );
        if (!landed.ready) {
          await takeShot(session.page, config.outDir, "create-live-failed", screenshots);
          throw new Error(`Squadron creation did not land in UI: ${landed.errorText ?? "unknown"}`);
        }

        const shownResultAddr = normalizeSpace(await session.page.getByTestId("s04-result-address").textContent()).replace(
          /\s+/g,
          "",
        );
        if (!shownResultAddr.includes(createdMultisig.slice(0, 4)) || !shownResultAddr.includes(createdMultisig.slice(-4))) {
          throw new Error(`Result address "${shownResultAddr}" did not match created multisig ${createdMultisig}`);
        }
        await takeShot(session.page, config.outDir, "create-live-created", screenshots);
        siteObserved.result = { address: shownResultAddr };
        steps.push({
          name: "create-live.sign-and-land",
          status: "PASS",
          detail: `Created multisig=${createdMultisig} sig=${String(createdSig ?? "")}`,
        });

        // Also check the app's squadrons list & overview in the same session where `done()` recorded the squadron.
        session.setScreen("S03-verify-created-session");
        await session.page.goto(`${config.baseUrl}/squadrons`, {
          waitUntil: "domcontentloaded",
          timeout: config.stepTimeoutMs,
        });
        await session.page.getByTestId("s03").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
        const rowLink = session.page.locator(`[data-testid="s03-row-${createdMultisig}"] a[href="/s/${createdMultisig}"]`);
        await rowLink.waitFor({ state: "visible", timeout: config.stepTimeoutMs });
        await takeShot(session.page, config.outDir, "create-live-s03-listed", screenshots);
        session.setScreen("S05-verify-created-session");
        await rowLink.click();
        await session.page.getByTestId("s05").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
        const s05Wait = await waitForSelectorOrError(
          session.page,
          "section.s05-hero:not(.is-skel)",
          [".s05-cover__error"],
          config.stepTimeoutMs,
        );
        if (!s05Wait.ready) {
          throw new Error(`New squadron overview did not load: ${s05Wait.errorText ?? "unknown"}`);
        }
        const thresholdText = normalizeSpace(await session.page.getByTestId("s05-metric-threshold").textContent());
        if (!thresholdText.includes("2 of 2")) {
          throw new Error(`New squadron overview showed threshold "${thresholdText}", expected "2 of 2"`);
        }
        await takeShot(session.page, config.outDir, "create-live-s05-overview", screenshots);
        journal.uiVerified = {
          listedInSquadrons: true,
          overviewOpened: true,
          verifiedAt: new Date().toISOString(),
        };
        steps.push({
          name: "create-live.verify-ui",
          status: "PASS",
          detail: `Listed in S03 and opened S05 overview (threshold="${thresholdText}")`,
        });
      } finally {
        await session.close();
      }
    }

    // Step 3: Read newly landed Multisig account on BOTH endpoints and verify all entered fields + spend cap.
    if (!createdCreateKey) {
      throw new Error("Missing createKey for on-chain verification");
    }
    const onChain = await readAndVerifyCreatedMultisig(rpc, {
      multisig: createdMultisig,
      createKey: createdCreateKey,
      members: expectedMembers,
      threshold: TARGET_THRESHOLD,
      timeLockSec: TARGET_TIMELOCK_SEC,
      rentCollector: "vault0",
    });
    const afterBal = await readVerifiedCreatorBalance(rpc, creator);
    const outflow = BigInt(creatorLamportsBefore) - BigInt(afterBal.lamports);
    const actualOutflow: U64 = (outflow > 0n ? outflow : 0n).toString();
    if (BigInt(actualOutflow) > BigInt(config.caps.maxLamports)) {
      throw new Error(
        `LAMPORTS_CAP_EXCEEDED: actual creator outflow ${actualOutflow} lamports exceeded cap ${config.caps.maxLamports}`,
      );
    }
    recordCreateConfirmed(
      config.journalPath,
      journal,
      {
        multisig: createdMultisig,
        createKey: createdCreateKey,
        ...(createdSig ? { signature: createdSig } : {}),
        slot: onChain.snapshot.slot,
        actualLamportsOutflow: actualOutflow,
      },
      secrets,
    );
    comparisons.onChain = {
      multisig: onChain.snapshot.multisig,
      createKey: onChain.snapshot.createKey,
      threshold: onChain.snapshot.threshold,
      timeLockSec: onChain.snapshot.timeLockSec,
      configAuthority: onChain.snapshot.configAuthority,
      rentCollector: onChain.snapshot.rentCollector,
      members: onChain.snapshot.members,
      actualLamportsOutflow: actualOutflow,
      actualSolOutflow: formatLamportsToSol(actualOutflow),
      endpoints: onChain.endpoints,
      ...(verifiedTx ? { wireHash: (verifiedTx as CreateVerificationPass).messageHash } : {}),
    };
    steps.push({
      name: "create-live.verify-chain",
      status: "PASS",
      detail:
        `Verified new multisig ${createdMultisig} on both endpoints (slot=${onChain.snapshot.slot}, ` +
        `threshold=2/2, lock=60s, outflow=${formatLamportsToSol(actualOutflow)} SOL)`,
    });

    // Step 4 (resume path): if UI was not yet verified in the create session, verify in a fresh session.
    if (!journal.uiVerified?.overviewOpened) {
      const verifySession = await createCreateSession(
        browser,
        config,
        { kind: "dry-refuse", publicKey: creator },
        "Operator Member 1 (Verify)",
        defects,
        sendTxRequests,
        secrets,
      );
      try {
        verifySession.setScreen("S03-verify-new");
        await verifySession.page.goto(`${config.baseUrl}/squadrons`, {
          waitUntil: "domcontentloaded",
          timeout: config.stepTimeoutMs,
        });
        await verifySession.page.getByTestId("s03").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
        await applyConnectionSettingsInUi(verifySession.page, config);

        const rowSel = `[data-testid="s03-row-${createdMultisig}"] a[href="/s/${createdMultisig}"]`;
        await verifySession.page.locator(rowSel).waitFor({ state: "visible", timeout: config.stepTimeoutMs });
        await takeShot(verifySession.page, config.outDir, "create-live-s03-listed", screenshots);

        verifySession.setScreen("S05-verify-new");
        await verifySession.page.locator(rowSel).click();
        await verifySession.page.getByTestId("s05").waitFor({ state: "visible", timeout: config.stepTimeoutMs });
        const s05Wait = await waitForSelectorOrError(
          verifySession.page,
          "section.s05-hero:not(.is-skel)",
          [".s05-cover__error"],
          config.stepTimeoutMs,
        );
        if (!s05Wait.ready) {
          throw new Error(`New squadron overview did not load: ${s05Wait.errorText ?? "unknown"}`);
        }
        const thresholdText = normalizeSpace(await verifySession.page.getByTestId("s05-metric-threshold").textContent());
        if (!thresholdText.includes("2 of 2")) {
          throw new Error(`New squadron overview showed threshold "${thresholdText}", expected "2 of 2"`);
        }
        await takeShot(verifySession.page, config.outDir, "create-live-s05-overview", screenshots);
        journal.uiVerified = {
          listedInSquadrons: true,
          overviewOpened: true,
          verifiedAt: new Date().toISOString(),
        };
        steps.push({
          name: "create-live.verify-ui",
          status: "PASS",
          detail: `Listed in S03 and opened S05 overview (threshold="${thresholdText}")`,
        });
      } finally {
        await verifySession.close();
      }
    }

    journal.status = "completed";
    saveCreateJournalAtomic(config.journalPath, journal, secrets);
  } catch (e) {
    const msg = redactText(e instanceof Error ? e.message : String(e), secrets);
    const isGuard = e instanceof CreateWalletGuardError;
    recordCreateFailed(config.journalPath, journal, isGuard ? "refused" : "failed", msg, secrets);
    journal.status = isGuard ? "stopped" : "failed";
    journal.lastError = msg;
    saveCreateJournalAtomic(config.journalPath, journal, secrets);
    steps.push({ name: "create-live.stop", status: "FAIL", detail: msg });
  }

  const stepsPassed = steps.filter((s) => s.status === "PASS").length;
  const ok = journal.status === "completed" && stepsPassed === steps.length;
  const signatures = createdSig
    ? [{ step: "create", signature: createdSig, ...(journal.createStep?.slot !== undefined ? { slot: journal.createStep.slot } : {}), signer: creator }]
    : [];

  return {
    format: "opensquadron-web-int-report-v1",
    mode: "create-live",
    status: ok ? "PASS" : "FAIL",
    baseUrl: config.baseUrl,
    multisig: createdMultisig,
    run: ok ? 1 : 0,
    stepsPassed,
    stepsTotal: steps.length,
    signatures,
    site: siteObserved,
    comparisons,
    walletRequests: [],
    sendTransactionRequests: sendTxRequests,
    steps,
    defects,
    screenshots,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}
