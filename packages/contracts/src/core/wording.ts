/**
 * The key list of the wording table (`packages/decode/src/words/wording.json`, owned by DEC-04).
 * One entry per decoded action kind and one per push type (push titles come from the same table).
 */
import { z } from "zod";
import { ACTION_KINDS } from "./decode.ts";
import type { ActionKind, ActionKindV13 } from "./decode.ts";
import { PUSH_TYPES } from "./market.ts";
import type { PushType } from "./market.ts";

export type ActionWordingKey = ActionKind;
export type PushWordingKey = `push.${PushType}`;
export type WordingKey = ActionWordingKey | PushWordingKey;

export const ACTION_WORDING_KEYS: readonly ActionWordingKey[] = ACTION_KINDS;
export const PUSH_WORDING_KEYS: readonly PushWordingKey[] = PUSH_TYPES.map((t) => `push.${t}` as const);
export const WORDING_KEYS: readonly WordingKey[] = [...ACTION_WORDING_KEYS, ...PUSH_WORDING_KEYS];
/**
 * v1.3. Keys of the action kinds added in v1.3. The table may carry them and must not carry any other extra
 * key; they become required when `DecodedAction` itself gains the kinds.
 */
export const ACTION_WORDING_KEYS_V13 = ["perp.trade"] as const satisfies readonly ActionKindV13[];
export type ActionWordingKeyV13 = (typeof ACTION_WORDING_KEYS_V13)[number];
/** v1.3. `WORDING_KEYS` followed by `ACTION_WORDING_KEYS_V13`. */
export const WORDING_KEYS_V13: readonly (WordingKey | ActionWordingKeyV13)[] = [...WORDING_KEYS, ...ACTION_WORDING_KEYS_V13];

/** One title and its lines. Templates name action fields in braces, for example `{amount}`. */
export interface WordingEntry {
  title: string;
  lines: string[];
}
type Flat<T> = { [K in keyof T]: T[K] };
/** Every `WordingKey`, plus the optional v1.3 action keys. */
export type WordingTable = Flat<{ [K in WordingKey]: WordingEntry } & { [K in ActionWordingKeyV13]?: WordingEntry }>;

export const WordingEntrySchema = z.object({ title: z.string().min(1), lines: z.array(z.string()) });
/** Strict: a table with a missing or an extra key fails. */
export const WordingTableSchema = z.strictObject({
  ...(Object.fromEntries(WORDING_KEYS.map((k) => [k, WordingEntrySchema])) as Record<WordingKey, typeof WordingEntrySchema>),
  ...(Object.fromEntries(ACTION_WORDING_KEYS_V13.map((k) => [k, WordingEntrySchema.optional()])) as Record<
    ActionWordingKeyV13,
    z.ZodOptional<typeof WordingEntrySchema>
  >),
});
