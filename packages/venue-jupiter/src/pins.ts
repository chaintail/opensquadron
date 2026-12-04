/** Mainnet identities. Amounts and oracle values are never inferred from these pins. */
export const JUPITER_PROGRAM_ID = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
export const JUPITER_POOL = '5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq';
export const JUPITER_IDL = '38GK1i4cQPAxqrbfKX4RRMNfXpKRn5PgLFHVJeXm1C8Y';
export const DOVES_PROGRAM_ID = 'DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e';
export const JUPITER_CUSTODIES = Object.freeze({
  SOL: '7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz',
  BTC: '5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm',
  ETH: 'AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn',
  USDC: 'G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa',
  USDT: '4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk',
});

/** The sixth stable custody is decoded without registering another derivatives symbol. */
export const JUPITER_POOL_CUSTODY_PINS = Object.freeze([
  ...Object.values(JUPITER_CUSTODIES),
  'DdwY1ELc9rRK7xNL3hTXabSFBmVrTPpfsUZSv2Y3LL1U',
]);
