import type { Ix } from "@opensquadron/contracts";
import { createDecoderRegistry } from "./builtins.ts";
import { decompileStoredMessage } from "./message.ts";
import type { DecodeContext, DecodeResult, DecoderRegistry } from "./registry.ts";

export { createDecoderRegistry } from "./builtins.ts";
export { DecoderRegistry } from "./registry.ts";
export type { DecodeContext, DecodeResult, InstructionDecoder } from "./registry.ts";
export { decompileStoredMessage, parseStoredMessage } from "./message.ts";

export function decodeInstruction(instruction: Ix, context: DecodeContext = {}, registry: DecoderRegistry = createDecoderRegistry()): DecodeResult {
  return registry.decode(instruction, context);
}

export function decodeInstructions(instructions: readonly Ix[], context: DecodeContext = {}, registry: DecoderRegistry = createDecoderRegistry()): DecodeResult {
  const results = instructions.map(instruction => registry.decode(instruction, context));
  return { actions: results.flatMap(result => result.actions), flags: results.flatMap(result => result.flags) };
}

export function decodeStoredMessage(
  message: Parameters<typeof decompileStoredMessage>[0],
  options: Parameters<typeof decompileStoredMessage>[1] & { context?: DecodeContext; registry?: DecoderRegistry } = {},
): DecodeResult {
  return decodeInstructions(decompileStoredMessage(message, options), options.context, options.registry);
}
