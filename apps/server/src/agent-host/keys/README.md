# Agent keys

One Ed25519 key per squadron. The members add it with an `addMember` config proposal that grants Initiate only, so the Squads program refuses any vote or execute it signs. On top of that, the server signs with it only through the proposal-only guard.

## Use

```ts
import { AgentKeyService } from "./index.ts";

const keys = AgentKeyService.fromEnv();                 // AGENT_KEY_SECRET, AGENT_KEYS_DIR
const { key, addMember } = keys.create(multisig);       // addMember: Initiate only, for the members to propose
keys.pause(multisig); keys.resume(multisig);
const signed = await keys.signProposal(multisig, prepared, intent); // intent: the SignIntent of the proposal the agent chose
// signed.txB64 is ready to send; signed.signature is the transaction id
```

`signProposal` is the only signing path. In order:

1. The record is read from disk. A paused agent is refused with `paused`. An intent for another squadron is refused with `wrongMultisig`.
2. `signProposalOnly` from `@opensquadron/agent/server` runs `assertProposalOnly` with the agent address as the only signer and the intent (action, multisig, vault index, transaction index, payload hash), which never comes from `prepared`. A vote, an execute, a config transaction, a foreign program, another squadron or a payload other than the one chosen is refused here with the guard's `TxRefusedError`.
3. The record is read again; a pause that landed in the meantime still refuses.
4. The key is decrypted, signs exactly the checked message bytes once and is dropped; the seed buffer is wiped.
5. The signature is verified against the agent address before it is placed.

Every `AgentKeyError` carries a fixed sentence and a code (`AGENT_KEY_ERROR_STATUS` gives the HTTP status). No error, view, log line or inspection of these objects contains a key or the server secret.

## At rest

| Item | Value |
| --- | --- |
| Directory | `AGENT_KEYS_DIR`, default `state/agent-keys` relative to the working directory; created 0700, refused if group or others can read it |
| File | `<multisig>.json`, 0600, written to a temporary file and linked into place; a new key never replaces an existing one |
| Sealing | AES-256-GCM; key from HKDF-SHA256 over the server secret with a random 32-byte salt per record; additional data binds the squadron and the agent address |
| Server secret | `AGENT_KEY_SECRET` from the host secret store: at least 32 random bytes as hex or base64, for example `openssl rand -base64 32` |

Without the server secret a key file opens to nothing: the ciphertext is the only copy of the seed, and a wrong secret, a changed byte or a record moved to another squadron reads `keyUnreadable`. Losing the secret loses the keys; the members then remove the agent member and add a new one.

## Importing a rig key

```
AGENT_KEY_SECRET=... node apps/server/src/agent-host/keys/import-key.ts \
  --multisig <squadron address> --key-file <keypair.json> [--role <role> | --expect <address>]
```

The file is a Solana keypair (a JSON array of 64 integers, or the 64 raw bytes). The command refuses a key whose address differs from the one `proof/rig-keys.json` records for the role (default `demo-agent`, the agent key of the presentation squadron) and prints only the squadron, the address and the `addMember` action. `importKey(multisig, { path } | { bytes })` does the same in code and wipes bytes it is given.

## Tests

```
npm -w @opensquadron/server test
```

`keys.test.ts` runs on the testkit SVM with the Squads program: a generated agent key is an Initiate-only member, its proposal lands; a forged vote and a config create are refused before decryption (the service holds the wrong secret and still answers with the guard's refusal); the key file does not open under another secret; a pause from another service instance stops signing. Keys in the tests are generated in the test.
