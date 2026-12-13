/** Isolated Vite entry for exercising the actual Wallet Standard adapter and app boundary. */
import { StrictMode, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useConnection, useWallet, type WalletContextState } from "@solana/wallet-adapter-react";
import { Keypair, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { SettingsProvider } from "../SettingsProvider.tsx";
import { IdentityProvider } from "../identity.tsx";
import { SigningBoundary } from "../SigningBoundary.tsx";
import { SigningNetworkError } from "../cluster.ts";
import { bindTransactionGuard } from "../transactionGuard.ts";
import { captureReviewSigner, useReviewSigner } from "../reviewSigner.ts";

const owner = Keypair.fromSeed(new Uint8Array(32).fill(11));
const other = Keypair.fromSeed(new Uint8Array(32).fill(12));
const chain = "solana:mainnet";
const sign = "solana:signTransaction";
const send = "solana:signAndSendTransaction";
const key = owner.publicKey.toBase58();
const account = (pair: Keypair) => ({
  address: pair.publicKey.toBase58(), publicKey: pair.publicKey.toBytes(), chains: [chain], features: [sign, send],
});
const listeners = new Set<(event: object) => void>();
const broadcast = (event: object) => { for (const listen of listeners) listen(event); };
let selected = [account(owner)];
let networks = [chain];
let gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
const calls = { prompts: 0, sent: 0, signed: 0, delivered: 0, wrongKey: 0 };
type Input = { transaction: Uint8Array; account: { address: string } };

async function signOnly(...inputs: Input[]) {
  calls.prompts++;
  if (inputs.some(item => item.account.address !== key)) calls.wrongKey++;
  await gate?.promise;
  return inputs.map(input => {
    const tx = VersionedTransaction.deserialize(input.transaction);
    tx.sign([owner]);
    calls.signed++;
    return { signedTransaction: tx.serialize() };
  });
}

async function sendOnly() {
  // This mock never sends anything and has no RPC client.
  calls.sent++;
  await gate?.promise;
  return [{ signature: new Uint8Array(64).fill(4) }];
}

const features: Record<string, unknown> = {
  "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: selected }) },
  "standard:disconnect": { version: "1.0.0", disconnect: async () => {} },
  "standard:events": { version: "1.0.0", on(_name: string, listener: (event: object) => void) {
    listeners.add(listener); return () => listeners.delete(listener);
  } },
  [sign]: { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], signTransaction: signOnly },
  [send]: { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], signAndSendTransaction: sendOnly },
};

const device = {
  name: "Signing fixture", version: "1.0.0", icon: "data:image/svg+xml;base64,PHN2Zy8+",
  get chains() { return networks; },
  get accounts() { return selected; },
  get features() { return features; },
};
const register = (api: { register: (wallet: object) => void }) => api.register(device);
window.addEventListener("wallet-standard:app-ready", event => register((event as CustomEvent).detail));
window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));

type Change = "cycle" | "disconnect" | "absent" | "malformed" | "chain" | "accountChain" | "swap" | "uncapable" |
  "legacySign" | "legacySend" | "replaceSign" | "restore" | "unrelated";
type Request = "legacy" | "v0" | "all" | "send";
let latest: WalletContextState, saved: WalletContextState;
let responses: (Transaction | VersionedTransaction)[] = [];
function accountChange(accounts: typeof selected) {
  selected = accounts;
  broadcast({ accounts: selected });
}
async function change(kind: Change) {
  if (kind === "cycle") { accountChange([account(other)]); accountChange([account(owner)]); }
  if (kind === "swap") accountChange([account(other)]);
  if (kind === "disconnect") {
    const adapter = latest.wallet!.adapter;
    accountChange([]);
    accountChange([account(owner)]);
    await adapter.connect();
  }
  if (kind === "absent") selected = [];
  if (kind === "malformed") accountChange([{ ...account(owner), publicKey: other.publicKey.toBytes() }]);
  if (kind === "uncapable") accountChange([{ ...account(owner), features: [send] }]);
  if (kind === "accountChain") accountChange([{ ...account(owner), chains: ["solana:devnet"] }]);
  if (kind === "chain" || kind === "restore") {
    networks = kind === "chain" ? ["solana:devnet"] : [chain];
    broadcast({ chains: networks });
  }
  if (kind === "restore") accountChange([account(owner)]);
  if (kind === "legacySign" || kind === "legacySend" || kind === "replaceSign" || kind === "restore") {
    features[sign] = { version: "1.0.0", supportedTransactionVersions: kind === "legacySign" ? ["legacy"] : ["legacy", 0],
      signTransaction: kind === "replaceSign" ? (...items: Input[]) => signOnly(...items) : signOnly };
    features[send] = { version: "1.0.0", supportedTransactionVersions: kind === "legacySend" ? ["legacy"] : ["legacy", 0],
      signAndSendTransaction: sendOnly };
    broadcast({ features });
  }
  if (kind === "unrelated") {
    networks = [chain, "solana:testnet"];
    features["fixture:local"] = { version: "1.0.0" };
    accountChange([account(owner), account(other)]);
    broadcast({ chains: networks, features });
  }
}

const message = (tx: Transaction | VersionedTransaction) => tx instanceof Transaction ? tx.serializeMessage() : tx.message.serialize();
let review: ReturnType<typeof useReviewSigner>;
let attempt = 0;
function Review() {
  const signer = useReviewSigner();
  useLayoutEffect(() => { review = signer; }, [signer]);
  return null;
}
function Probe() {
  const wallet = useWallet();
  const [count, next] = useState(0);
  const { connection } = useConnection();
  useLayoutEffect(() => { latest = wallet; });
  useLayoutEffect(() => {
    async function run(kind: Request, prior: boolean | "review" = false) {
      const current = prior === "review" ? { ...latest, signTransaction: review.signTransaction } : prior ? saved : latest;
      const instruction = new TransactionInstruction({ programId: other.publicKey, keys: [], data: Buffer.from([1,2]) });
      const recentBlockhash = other.publicKey.toBase58();
      const legacy = new Transaction({ feePayer: owner.publicKey, recentBlockhash }).add(instruction);
      const v0 = bindTransactionGuard(new VersionedTransaction(new TransactionMessage({
        payerKey: owner.publicKey, recentBlockhash, instructions: [instruction],
      }).compileToV0Message()), () => true);
      responses = kind === "all" ? [v0, legacy] : [kind === "legacy" ? legacy : v0];
      const expected = responses.map(tx => Uint8Array.from(message(tx)));
      try {
        if (kind === "send") {
          await current.sendTransaction(v0, connection);
          return "sent";
        }
        if (!current.signTransaction || !current.signAllTransactions) return "noSigner";
        const result = kind === "all" ? await current.signAllTransactions(responses)
          : [await current.signTransaction(responses[0]!)];
        if (result.length !== expected.length || !result.every((tx, i) => {
          const bytes = message(tx);
          const signature = tx instanceof Transaction ? tx.signature : tx.signatures[0];
          return signature && bytes.length === expected[i]!.length && bytes.every((x, j) => x === expected[i]![j]) &&
            ed25519.verify(signature, bytes, owner.publicKey.toBytes());
        })) return "invalidResponse";
        calls.delivered++;
        return "delivered";
      } catch (error) {
        if (error instanceof SigningNetworkError) return error.reason;
        return error instanceof Error && /changed|ended/.test(error.message) ? "transaction" : "rejected";
      }
    }
    window.__signingProbe = {
      calls, change, run,
      remember() { saved = latest; },
      current() { return review.current(); },
      capture() {
        const mine = ++attempt;
        review = captureReviewSigner(latest.signTransaction, () => mine === attempt);
      },
      cancel() { attempt++; },
      reopen() { next(n => n + 1); },
      hold() { gate = Promise.withResolvers<void>(); },
      release() { gate?.resolve(); gate = undefined; },
      changed() { (responses[0] as VersionedTransaction).message.recentBlockhash = key; },
      reorder() { responses.reverse(); },
    };
  }, [connection]);

  return <><button type="button" onClick={() => {
    const name = wallet.wallets.find(item => item.adapter.name === device.name)?.adapter.name;
    if (name) wallet.select(name);
  }}>{wallet.connected && wallet.publicKey?.toBase58() === key ? "Ready" : "Connect fixture"}</button>
    {wallet.connected && <Review key={count} />}</>;
}

declare global {
  interface Window {
    __signingProbe: {
      calls: typeof calls;
      change: typeof change;
      run(kind: Request, prior?: boolean | "review"): Promise<string>;
      remember(): void;
      current(): boolean;
      capture(): void;
      cancel(): void;
      reopen(): void;
      hold(): void;
      release(): void;
      changed(): void;
      reorder(): void;
    };
  }
}
createRoot(document.getElementById("root")!).render(
  <SettingsProvider><IdentityProvider><StrictMode><SigningBoundary>
    <Probe />
  </SigningBoundary></StrictMode></IdentityProvider></SettingsProvider>,
);
