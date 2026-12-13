/** Keep one-time HTTP access out of child process pipes and service logs. */
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, readFileSync, writeSync } from "node:fs";
import { isatty } from "node:tty";

export function foregroundTerminal(): boolean {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) return false;
  // A shell background job can inherit all three terminal descriptors.
  try {
    if (process.platform === "linux") {
      const stat = readFileSync("/proc/self/stat", "utf8");
      // Fields after the parenthesized command start at 3. Compare process group (5)
      // and terminal foreground group (8), with a controlling terminal (7).
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Number(fields[4]) !== 0 && Number(fields[2]) > 0 && fields[2] === fields[5];
    }
    if (process.platform === "darwin" || process.platform === "freebsd") {
      const [group, foreground] = execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "pgid=,tpgid="], {
        encoding: "utf8", env: { LC_ALL: "C" }, timeout: 1_000, stdio: ["ignore", "pipe", "ignore"],
      }).trim().split(/\s+/);
      return Number(group) > 0 && group === foreground;
    }
  } catch { /* No reliable foreground signal. The operator can still provide a token. */ }
  return false;
}

/** Never use process stdout, stderr, an injected logger or a regular file for the secret. */
export function showPrivateToken(token: string): boolean {
  if (!foregroundTerminal()) return false;
  try {
    const fd = openSync("/dev/tty", constants.O_WRONLY | constants.O_NOCTTY);
    try {
      if (!isatty(fd)) return false;
      const text = `Private bearer token (shown once)\n${token}\n`;
      return writeSync(fd, text) === text.length;
    } finally { closeSync(fd); }
  } catch {
    return false;
  }
}
