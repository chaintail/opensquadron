import { PublicKey } from '@solana/web3.js';

const key = (address: string) => new PublicKey(address);
export const TOKEN = key('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA = key('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const USDC = key('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const SQUADS = {
  program: key('SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf'),
  programConfig: key('BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr'),
};
const jupiterProgram = key('PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu');
export const JUP = {
  program: jupiterProgram,
  pool: key('5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq'),
  custodySol: key('7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz'),
  custodyUsdc: key('G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa'),
  perpetuals: PublicKey.findProgramAddressSync([Buffer.from('perpetuals')], jupiterProgram)[0],
  eventAuthority: PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], jupiterProgram)[0],
};
const percolatorCore = key('EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB');
const dex = key('6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn');
export const PERC = {
  core: percolatorCore,
  matcher: key('D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7'),
  dex,
  dexVault: PublicKey.findProgramAddressSync([Buffer.from('dvlt'), dex.toBuffer()], percolatorCore)[0],
  btcMarket: key('4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp'),
  ethMarket: key('74R9JRiAPgt1J7Aq9UVS2uhzY8hNds6J5tEjGwqAbB16'),
  btcFeed: key('GJ2bfPSgXcEBWMfuFXicboWqWf75Xy4dESX36ojBciNV'),
  ethFeed: key('6YhCw6hZwkQQ22MtYeXn7zLwGRKqM1AUCTLkSiMpuuA9'),
  ammCtx: key('WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD'),
  lpPortfolio: key('FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ'),
};
