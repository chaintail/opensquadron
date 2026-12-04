import type { SimReason, SimulationResult } from '@opensquadron/contracts';

export const SQUADS_PROGRAM = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';
export const JUPITER_PROGRAM = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
const PERC_CORE = 'EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB';
const PERC_MATCHER = 'D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7';

/** Codes are scoped to the failing program, never inferred from a bare number or program log text. */
export function simulationReason(result: Pick<SimulationResult, 'err' | 'logs'>, context: { unfilledJupiterClose?: boolean } = {}): SimReason {
  const failure = result.logs.map(line => /^Program (\w+) failed: (.*)$/.exec(line)).find(m => m !== null);
  const program = failure?.[1];
  const text = failure?.[2] ?? '';
  const codeText = /custom program error: (0x[0-9a-f]+|[0-9]+)/i.exec(text)?.[1];
  const code = codeText ? Number(codeText) : undefined;
  if (program === SQUADS_PROGRAM && code === 6021) return 'locked';
  // Jupiter IDL; 6015 is generic InvalidArgument unless verified bytes prove an unfilled close.
  if (program === JUPITER_PROGRAM) {
    if ([6003, 6044, 6045, 6046].includes(code!)) return 'staleOracle';
    if ([6008, 6021, 6038].includes(code!)) return 'priceBandPassed';
    if (code === 6019) return 'insufficientFunds';
    if (code === 6015 && context.unfilledJupiterClose) return 'notFilledYet';
    if ([6022, 6023, 6024, 6025, 6027, 6033, 6035, 6060, 6061, 6062].includes(code!)) return 'venueRefusesFill';
  }
  // Measured P0 and percolator-lean / percolator-cli scout error table.
  if (program === PERC_CORE) {
    if ([106, 122, 300].includes(code!)) return 'staleOracle';
    if (code === 130) return 'priceBandPassed';
    if (code === 107) return 'insufficientFunds';
    if (code === 115) return 'venueRefusesFill';
  }
  if (program === PERC_MATCHER) {
    if ([604, 606].includes(code!)) return 'staleOracle';
    if (code === 600) return 'venueRefusesFill';
  }
  if ((program === '11111111111111111111111111111111' && /insufficient lamports|custom program error: 0x1\b/i.test(text)) ||
      (['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'].includes(program ?? '') && code === 1) ||
      /"InsufficientFundsFor(Fee|Rent)"/.test(result.err ?? '')) return 'insufficientFunds';
  return 'programError';
}
