/**
 * Phoenix mainnet identities. Program ids, the global configuration and the Ember state match the Rise SDK
 * 0.12.1 mainnet constants; the market accounts and the perp asset map were read from mainnet on 2026-12-04
 * and checked against the public API's market list.
 * Amounts, prices and rates are never inferred from these pins.
 */
export const PHOENIX_ETERNAL_PROGRAM_ID = 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih';
export const PHOENIX_EMBER_PROGRAM_ID = 'EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy';
export const PHOENIX_HAWKEYE_PROGRAM_ID = 'RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj';
export const PHOENIX_EMBER_STATE = '6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz';
export const PHOENIX_LOG_AUTHORITY = 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS';
export const PHOENIX_GLOBAL_CONFIG = '2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ';
/** The account that lists every perp market with its price, risk and funding state. */
export const PHOENIX_PERP_ASSET_MAP = '2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC';
export const PHOENIX_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const PHOENIX_MARKETS = Object.freeze({
  SOL: '71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2',
  BTC: 'AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7',
  ETH: '9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88',
});
/** Asset ids in the perp asset map. */
export const PHOENIX_ASSET_IDS = Object.freeze({ SOL: 0, BTC: 1, ETH: 2 });
/** Deploy slots measured by the G-X0 run on 2026-12-04. */
export const PHOENIX_DEPLOY_SLOTS = Object.freeze({ eternal: 476706611, ember: 395020704, hawkeye: 466314629 });
export const PHOENIX_API_URL = 'https://perp-api.phoenix.trade';
