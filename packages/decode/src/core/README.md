# Core instruction decoding

`decodeInstruction` and `decodeInstructions` return contract `DecodedAction[]`
and `RiskFlag[]` in instruction order. `createDecoderRegistry()` includes System,
SPL Token, Token-2022, associated token accounts, ComputeBudget and both Memo
programs. A caller can register a venue decoder on its own registry instance;
duplicate registrations fail.

```ts
import { decodeStoredMessage } from "@opensquadron/decode";

const { actions, flags } = decodeStoredMessage(storedMessageBytes, {
  encoding: "borsh",
  lookupTables: verifiedLookupTables,
  context: {
    assets: verifiedAssetsByMint,
    tokenAccounts: verifiedAssetsByTokenAccount,
  },
});
```

`decompileStoredMessage` accepts either the SDK's `VaultTransactionMessage` or
its bytes and returns contract `Ix[]`. The byte input is the message field, not
the enclosing account. Account messages use Borsh u32 vector lengths; create
instruction messages use `encoding: "compact"` for Squads' u8/u16 SmallVec
lengths. An encoding is never guessed. `parseStoredMessage` exposes the parsed
SDK shape for callers that need the header or lookup references.

Lookup indices resolve against static keys, then all tables' writable keys,
then all tables' readonly keys. Program IDs use that same complete key list.
Missing tables, invalid headers, invalid indices, excess account counts,
truncation and trailing message bytes throw before any decoded result escapes.
Ephemeral signers retain the stored message's signer privileges.

These functions perform no RPC calls or caching. In the signing path the caller
must supply the stored message, tables and token metadata from device reads
compared byte for byte across two independent endpoints. A mismatch remains a
Stop outside this decoder; decoding success is no proof of endpoint agreement,
simulation success or execution eligibility.

Core byte conversion uses browser APIs and has no Node `Buffer` global
dependency. Transfers preserve raw u64 precision using integer strings with decimal
placement. Unchecked token transfers need the source token account's mint and
decimals in `tokenAccounts`; absent metadata yields a raw unknown action.
Checked transfers obtain mint and decimals from their bytes and reject supplied
metadata that disagrees. No token symbol or decimals are inferred from an
address. For Token-2022, supported base instructions use its own program ID;
unsupported extension instructions remain unknown.

Supported token instructions are transfer, transfer checked, approve, approve
checked, set authority, close account, and initialize account variants 1, 2 and
3. ATA create and idempotent create verify the associated address and program
accounts. Approve and close produce `TOKEN_DELEGATE_OR_CLOSE`; set authority
produces `AUTHORITY_CHANGE`, including authority removal. Nontrivial System
assign and allocate operations conservatively produce `VAULT_TAKEOVER` for
their target account. Assign to System and zero-byte allocation have no
takeover flag. Nonce operations keep their bytes and add `NONCE_USE`.

Unregistered programs, unsupported instructions and malformed built-in payloads
produce `unknown` plus `UNKNOWN_PROGRAM`, with accounts and original data hex.
Invalid base64 is an input error. The MIT describe port also retains Stake,
Vote and upgradeable-loader authority detection. Contracts have no action kinds
for those operations, so the adapter retains raw unknown actions and adds their
authority danger flags. It does not claim semantic coverage of their other
operations or balance-dependent vote-account closure detection.

The describe modules are adapted from Squads' public-v4-client commit
`02bbd7d4`; its MIT notice is in `LICENSE.public-v4-client`. The decompiler uses
the public client's stored header mapping, with local lookup resolution to
support loaded program IDs. No upstream connection-loading helpers enter the
signing path.

Run acceptance with `npm -w @opensquadron/decode test` and the repository check
with `npm run typecheck`. Tests use the committed contract fixtures, official
program instruction builders, and every case of `squads/message.json`, including
the lookup-loaded program. No live network, keys or funded accounts are needed.
