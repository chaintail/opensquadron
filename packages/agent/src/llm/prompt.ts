/**
 * Prompts and reply parsing shared by the model providers. Options go out as id and summary only; the
 * reply is read as an id and a reason, nothing else.
 */
import type { LlmChoiceInput, LlmWriteKind } from "@opensquadron/contracts/agentic";

export const CHOOSE_SYSTEM =
  "You help a treasury team pick one option from a fixed list. Reply with one JSON object " +
  '{"id": "<option id>", "reason": "<one or two sentences>"} and nothing else. ' +
  "The id must be copied from the list. Do not compute, change or propose any amount.";

export const WRITE_SYSTEM =
  "You write short, plain text for a treasury team from the facts you are given. " +
  "Use only the figures in the facts, copied as written. Do not compute, round or invent any figure.";

export function chooseUser(input: LlmChoiceInput): string {
  const options = input.options.map((o) => `- ${o.id}: ${o.summary}`).join("\n");
  return `Facts (JSON):\n${JSON.stringify(input.facts)}\n\nOptions:\n${options}`;
}

export function writeUser(kind: LlmWriteKind, facts: unknown): string {
  return `Write the ${kind} from these facts (JSON):\n${JSON.stringify(facts)}`;
}

/** Reads a JSON object out of reply text, tolerating a code fence or text around it. Null when none parses. */
export function parseReply(text: string): unknown {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1] !== undefined) candidates.push(fence[1].trim());
  const a = trimmed.indexOf("{");
  const b = trimmed.lastIndexOf("}");
  if (a >= 0 && b > a) candidates.push(trimmed.slice(a, b + 1));
  for (const c of candidates) {
    try {
      return JSON.parse(c) as unknown;
    } catch {
      // try the next candidate
    }
  }
  return null;
}
