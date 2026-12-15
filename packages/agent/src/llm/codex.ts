/**
 * Codex command line provider, for a person who self-hosts the agent and has a Codex subscription: the
 * `codex` program already signed in on the machine runs one non-interactive turn per request.
 *
 * It is selected only by explicit configuration (`provider: "codex-cli"`); nothing falls back to it.
 *
 * What the child gets:
 * - The prompt on standard input, nothing else. The arguments are fixed (and the optional model name), the
 *   working directory is a new empty directory removed afterwards, and the environment holds only what the
 *   program needs to find itself and its sign-in (`PATH`, `HOME`, `CODEX_HOME`, `LANG`, `TMPDIR`). No API key,
 *   RPC URL or other variable of the agent is passed on.
 * - `--sandbox read-only` (no file writes, no network for commands), `approval_policy="never"` (nothing can
 *   ask to leave the sandbox), `--ignore-user-config` and `--ignore-rules` (the person's own settings,
 *   servers, hooks and rules do not load; the sign-in still does), `--ephemeral` (no session is kept).
 *   The prompt also tells the model to answer from the text alone.
 * A run that passes `timeoutMs` is killed with its process group. Output is read as the final message only;
 * anything that does not parse to an offered option id is dealt with by `chooseOption` like any other provider.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmChoice, LlmWriteKind } from "@opensquadron/contracts/agentic";
import { CHOOSE_SYSTEM, WRITE_SYSTEM, chooseUser, parseReply, writeUser } from "./prompt.ts";
import { CODEX_CLI_PROVIDER_ID } from "./rule.ts";
import type { NamedLlmProvider } from "./rule.ts";

export interface CodexCliConfig {
  /** The program to run. Default `codex`, found through `PATH`. */
  command?: string;
  /** Optional model name for `--model`. When absent the program's own default applies. */
  model?: string;
  timeoutMs?: number;
  /** Largest output read before the run is stopped. */
  maxOutputBytes?: number;
}

export const CODEX_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const PASSED_ENV = ["PATH", "HOME", "CODEX_HOME", "LANG", "TMPDIR"] as const;

const GUARD =
  "Answer from the text below only. Do not run commands, read or write files, or use any tool. " +
  "Your final message must be exactly the answer asked for.";

/** The fixed arguments, in order; the prompt is read from standard input (`-`). */
export function codexArgs(workDir: string, model?: string): string[] {
  return [
    "exec",
    "--sandbox", "read-only",
    "--config", 'approval_policy="never"',
    "--ignore-user-config",
    "--ignore-rules",
    "--ephemeral",
    "--skip-git-repo-check",
    "--color", "never",
    "--cd", workDir,
    ...(model ? ["--model", model] : []),
    "-",
  ];
}

function childEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of PASSED_ENV) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

async function run(config: CodexCliConfig, prompt: string): Promise<string> {
  const timeoutMs = config.timeoutMs ?? CODEX_TIMEOUT_MS;
  const maxBytes = config.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const workDir = await mkdtemp(join(tmpdir(), "osq-codex-"));
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(config.command ?? "codex", codexArgs(workDir, config.model), {
        cwd: workDir,
        env: childEnv(),
        stdio: ["pipe", "pipe", "ignore"],
        detached: true,
        shell: false,
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const stop = (): void => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      const finish = (err: Error | null, text = ""): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) {
          stop();
          reject(err);
        } else resolve(text);
      };
      const timer = setTimeout(() => finish(new Error(`codex run timed out after ${timeoutMs} ms`)), timeoutMs);
      timer.unref();
      child.on("error", (e) => finish(new Error(`codex could not start: ${(e as NodeJS.ErrnoException).code ?? "error"}`)));
      child.stdout.on("data", (d: Buffer) => {
        size += d.length;
        if (size > maxBytes) finish(new Error("codex output is too long"));
        else chunks.push(d);
      });
      child.on("close", (code) => {
        if (code === 0) finish(null, Buffer.concat(chunks).toString("utf8"));
        else finish(new Error(`codex exited with code ${code ?? "none"}`));
      });
      child.stdin.on("error", () => {
        // the program closed its input early; the exit code says what happened
      });
      child.stdin.end(prompt);
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export function createCodexCliProvider(config: CodexCliConfig = {}): NamedLlmProvider {
  const ask = async (system: string, user: string): Promise<string> => {
    const text = (await run(config, `${GUARD}\n\n${system}\n\n${user}`)).trim();
    if (text.length === 0) throw new Error("model reply has no text");
    return text;
  };
  return {
    providerId: CODEX_CLI_PROVIDER_ID,
    ...(config.model ? { model: config.model } : {}),
    async choose(input): Promise<LlmChoice> {
      return parseReply(await ask(CHOOSE_SYSTEM, chooseUser(input))) as LlmChoice;
    },
    write: (kind: LlmWriteKind, facts: unknown) => ask(WRITE_SYSTEM, writeUser(kind, facts)),
  };
}
