import { PublicKey } from "@solana/web3.js";
const pk = (s) => new PublicKey(s);

export const SYSTEM = pk("11111111111111111111111111111111");
export const TOKEN = pk("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA = pk("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const USDC = pk("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

export const SQUADS = {
  program: pk("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"),
  programConfig: pk("BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr"),
};

// percolator-cli/lean-mainnet-r4.json (commit e3e534d)
export const PERC = {
  core: pk("EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB"),
  matcher: pk("D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7"),
  dex: pk("6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn"),
  btcMarket: pk("4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp"),
  ethMarket: pk("74R9JRiAPgt1J7Aq9UVS2uhzY8hNds6J5tEjGwqAbB16"),
  btcFeed: pk("GJ2bfPSgXcEBWMfuFXicboWqWf75Xy4dESX36ojBciNV"),
  ethFeed: pk("6YhCw6hZwkQQ22MtYeXn7zLwGRKqM1AUCTLkSiMpuuA9"),
  ammCtx: pk("WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD"),
  lpPortfolio: pk("FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ"),
};
PERC.dexVault = PublicKey.findProgramAddressSync([Buffer.from("dvlt"), PERC.dex.toBuffer()], PERC.core)[0];

// jupiter-perps-anchor-idl-parsing/src/constants.ts + perps.md 2.4
export const JUP = {
  program: pk("PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"),
  idl: pk("38GK1i4cQPAxqrbfKX4RRMNfXpKRn5PgLFHVJeXm1C8Y"),
  pool: pk("5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq"),
  custodySol: pk("7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz"),
  custodyUsdc: pk("G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa"),
};
JUP.perpetuals = PublicKey.findProgramAddressSync([Buffer.from("perpetuals")], JUP.program)[0];
JUP.eventAuthority = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], JUP.program)[0];
