/**
 * Pure read-state classifiers for S03 Squadrons and S01 Discovery.
 * A lagging second endpoint (`EndpointBehindError`) maps to checking/loading or stale with
 * automatic re-check, never to "not a Squads multisig", "did not load" or an empty list.
 */
import { isEndpointBehindError, isNotFoundError } from "../../data/live/errors.ts";
import type { PendingCreated } from "./book.ts";

export interface SquadronsListState {
  kind: "loading" | "stale" | "error" | "empty" | "ready";
  autoRecheck: boolean;
}

export function classifySquadronsList(input: {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  hasRows: boolean;
}): SquadronsListState {
  const behind = input.isError && isEndpointBehindError(input.error);
  if (behind) {
    return input.hasRows ? { kind: "stale", autoRecheck: true } : { kind: "loading", autoRecheck: true };
  }
  if (input.isPending && !input.hasRows) return { kind: "loading", autoRecheck: false };
  if (input.isError) return input.hasRows ? { kind: "stale", autoRecheck: false } : { kind: "error", autoRecheck: false };
  return input.hasRows ? { kind: "ready", autoRecheck: false } : { kind: "empty", autoRecheck: false };
}

export interface ExtraRowState {
  kind: "ready" | "confirming" | "checking" | "error";
  autoRecheck: boolean;
}

export function classifyExtraRow(input: {
  hasSnap: boolean;
  isError: boolean;
  error: unknown;
  pending: PendingCreated | null;
}): ExtraRowState {
  const behind = input.isError && isEndpointBehindError(input.error);
  if (input.hasSnap) return { kind: "ready", autoRecheck: behind };
  if (input.pending) {
    if (!input.isError) return { kind: "confirming", autoRecheck: false };
    if (behind || isNotFoundError(input.error)) return { kind: "confirming", autoRecheck: true };
    return { kind: "error", autoRecheck: false };
  }
  if (behind) return { kind: "checking", autoRecheck: true };
  if (input.isError) return { kind: "error", autoRecheck: false };
  return { kind: "checking", autoRecheck: false };
}

export interface PreviewState {
  kind: "loading" | "invalid" | "error" | "ready";
  autoRecheck: boolean;
}

export function classifyPreview(input: {
  isPending: boolean;
  isError: boolean;
  error: unknown;
}): PreviewState {
  if (input.isError && isEndpointBehindError(input.error)) return { kind: "loading", autoRecheck: true };
  if (input.isPending) return { kind: "loading", autoRecheck: false };
  if (input.isError) {
    const invalidAccount = input.error instanceof Error && /^Invalid (Squads owner|Multisig discriminator): /.test(input.error.message);
    return { kind: invalidAccount || isNotFoundError(input.error) ? "invalid" : "error", autoRecheck: false };
  }
  return { kind: "ready", autoRecheck: false };
}

export interface DiscoverState {
  kind: "loading" | "error" | "empty" | "ready";
  autoRecheck: boolean;
}

export function classifyDiscover(input: {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  count: number;
}): DiscoverState {
  if (input.isError && isEndpointBehindError(input.error)) {
    return input.count > 0 ? { kind: "ready", autoRecheck: true } : { kind: "loading", autoRecheck: true };
  }
  if (input.isPending) return { kind: "loading", autoRecheck: false };
  if (input.isError) return { kind: "error", autoRecheck: false };
  return input.count === 0 ? { kind: "empty", autoRecheck: false } : { kind: "ready", autoRecheck: false };
}
