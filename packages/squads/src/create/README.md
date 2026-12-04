# Squadron creation

`createSquadsCreateBuilders(rpc).createSquadron(args)` implements the frozen
`SquadsBuilders` creation method. Run it on the signing device with that
device's two-endpoint `Rpc`. It does not submit a transaction or ask for a
wallet key. Each call generates a fresh throwaway create key, signs only its
slot, and returns a `PreparedTx` for the creator's wallet to finish signing.
The create key is never returned or persisted.

```ts
import { createSquadsCreateBuilders, SQUADRON_CREATE_DEFAULTS } from '@opensquadron/squads';

const prepared = await createSquadsCreateBuilders(rpc).createSquadron({
  ...SQUADRON_CREATE_DEFAULTS,
  creator,
  members,
  threshold: 2,
});
```

Creation is always autonomous (`configAuthority: null`). The published defaults
are a 900-second time lock and vault 0 as rent collector. The contract requires
both argument fields, so typed callers spread the defaults as above. Runtime
omissions also receive those values. An explicit zero time lock, null rent
collector, or custom collector is preserved. Labels and member kinds do not
change permissions: Initiate, Vote and Execute map to bits 1, 2 and 4.

Every build verifies the canonical ProgramConfig PDA and creator account through
`readVerified`. A mismatch, non-independent endpoint pair, missing or misordered
account, invalid config discriminator or owner stops creation. The current
treasury and creation fee come from ProgramConfig on every call. Fee and payer
balance comparisons use exact integers, including values above 2^53. The fee
check covers the creation fee; the creator also needs account rent and network
fees. The program charges its current configured fee when creation executes.

The transaction contains one `multisig_create_v2` instruction with two signer
slots, no lookup tables and no explicit compute budget. `computeUnitLimit: 0`
means no budget instruction, as required by `txcheck`; the runtime's implicit
single-instruction budget applies. Packet size is measured before serialization.
The blockhash context must cover the verified account slots. After preparation,
changing the message or blockhash invalidates the create signature: rebuild the
whole prepared transaction when it expires. Before the wallet signs, use the
normal local decode, verification and hold-to-confirm flow.

Run offline from the repository root:

```sh
scripts/guards/run-job packages/squads/src/create/proof/acceptance -- node --test packages/squads/src/create/create.test.ts
scripts/guards/run-job packages/squads/src/create/proof/workspace-tests -- npm -w @opensquadron/squads test
scripts/guards/run-job packages/squads/src/create/proof/typecheck -- npm run typecheck
```

The golden create vector contains only public keys and all-zero signatures.
The test compares the entire unsigned preparation stage to its wire and message
bytes without changing the vector. Separate tests verify a real create-key
signature, preservation when the creator signs, and execution with signature
verification enabled in the pinned LiteSVM Squads program. They check stored
authority, members, threshold, lock, collector, and exact treasury fee deltas.
The local endpoint pair tests the `Rpc` contract; it does not prove independent
live providers. No network transaction or wallet-device gate is exercised here.

`browser.test.ts` builds an isolated browser bundle and executes it in a VM with
no host Buffer or process globals, then submits its output to the local chain.
SDK dependencies need Buffer and process compatibility shims in that bundle.
The unconfigured dependency failure and the requested web-shell change are
documented in `CHANGE-REQUESTS.md`. Test injection does not configure the app.
