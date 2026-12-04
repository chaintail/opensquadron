// G-X0 program ids. Eternal, Ember and log authority / global config match the Rise SDK 0.12.1 mainnet constants
// (ts/src/core/constants.ts) and the SDK localnet fixture (test-fixtures/default-localnet.json), which reuses them.
import { PublicKey } from "@solana/web3.js";

export const PHX = {
  eternal: new PublicKey("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"),
  ember: new PublicKey("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy"),
  hawkeye: new PublicKey("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj"),
  logAuthority: new PublicKey("GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"),
  globalConfig: new PublicKey("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"),
  emberState: new PublicKey("6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz"),
};
