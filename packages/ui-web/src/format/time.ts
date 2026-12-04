/**
 * Ages, clock times, countdowns and keys.
 *
 * Ages: "4 s", "3 min", "2 h", "5 d". Clock: 24-hour "14:02", with the date when not today
 * ("3 Dec 14:02"). Countdown: "0:42", "12:05", "1:02:03". Number and unit never split.
 */
import type { Address, UnixMs } from "@opensquadron/contracts";
import { NBSP } from "./number.ts";

/** "4 s", "3 min", "2 h", "5 d". Whole units, rounded down. */
export function age(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}${NBSP}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}${NBSP}min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}${NBSP}h`;
  return `${Math.floor(h / 24)}${NBSP}d`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function wallParts(at: UnixMs, timeZone?: string): { y: number; mo: number; d: number; h: number; mi: number } {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const get = (type: string) => Number(f.formatToParts(new Date(at)).find((p) => p.type === type)?.value ?? "0");
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute") };
}

/** "14:02" today, "3 Dec 14:02" on another day, "3 Dec 2025 14:02" in another year. */
export function clock(at: UnixMs, now: UnixMs, timeZone?: string): string {
  const a = wallParts(at, timeZone);
  const n = wallParts(now, timeZone);
  const hm = `${String(a.h).padStart(2, "0")}:${String(a.mi).padStart(2, "0")}`;
  if (a.y === n.y && a.mo === n.mo && a.d === n.d) return hm;
  const day = `${a.d}${NBSP}${MONTHS[a.mo - 1] ?? ""}`;
  return a.y === n.y ? `${day}${NBSP}${hm}` : `${day}${NBSP}${a.y}${NBSP}${hm}`;
}

/** "0:42", "12:05", "1:02:03". Seconds round up, so 0:00 shows only at the moment it unlocks. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** "5Fq2…Wd8K": four and four. */
export function shortKey(key: Address): string {
  return key.length <= 9 ? key : `${key.slice(0, 4)}…${key.slice(-4)}`;
}
