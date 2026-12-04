# Native proposal builders

`MessageCodec` compiles inner instructions to Squads SmallVec and stored Borsh,
decodes both formats with bounded lengths, and resolves stored instructions against
locally verified lookup tables. SmallVec uses fixed u8 vector lengths and a fixed
u16 instruction-data length. Stored Borsh uses u32 lengths. Neither includes a
recent blockhash. CPI program IDs may be loaded from a table; resolved loaded
keys use all tables' writable addresses followed by all readonly addresses.

`CreateBuilder` builds vault transaction creation, active or draft proposal
creation, exact-u64 SOL transfers, and SPL TransferChecked instructions for the
Token and Token-2022 programs. `transferProposal` packs vault transaction creation
and active proposal creation into one unsigned v0 transaction paid by the connected
member. It checks the transfer's canonical shape and derived vault authority.
Source and destination token accounts must already exist. Token-2022 extensions
requiring additional accounts need a separate reviewed builder.

The next transaction index comes from the verified Multisig account. On a collision,
read it again and rebuild the message and both instructions. Messages above the
packet limit are rejected before opening the wallet; this area does not implement
transaction-buffer submission or a split-transaction retry flow.

`ConfigExecuteBuilder` derives proposal and transaction PDAs and builds config
execution, including Anchor's absent optional-account sentinels and optional rent
payer/remaining accounts for reallocation. The caller derives the remaining
accounts from the locally decoded ConfigTransaction. The phone transaction helper
refuses any signer other than the connected member.

`ApprovalExecutionBuilder` combines approval and vault or config execution only
when the verified multisig's time lock is zero. Nonzero locks require separate
transactions. Vault execution reuses A-04's PDA checks and execute account order,
preserves stored table order, and supports compute budget and venue prelude.

`multisigCreate` and `multisigTransaction` cover the remaining full transaction
vector with a create-key signer. They use generated `MemberPermissions`, local
PDA derivation, sorted public member keys and exact integer serialization. This
does not establish wallet preservation of a create-key partial signature: that
remains the wallet integration gate. Treasury and creation fee must be read from
verified ProgramConfig; the instruction never hardcodes a fee.

All functions are local and unsigned. Before signing, the caller compares account
bytes from two independent endpoints, checks owners and PDAs, decodes the action,
runs the required execution simulation, and requires hold-to-confirm. A builder
result establishes none of those runtime gates by itself.

Validation on do-box:

```sh
python3 apps/android/chaincore/tx/create/run-check.py preflight python3 apps/android/chaincore/tx/create/verify-source.py
python3 apps/android/chaincore/tx/create/run-check.py guards node scripts/guards/all --task A-04b
python3 apps/android/chaincore/tx/create/run-check.py android-gate-3 ops/run-box/android-gate.sh /home/claude/code/opensquadron-wt/A-04b A-04b
python3 apps/android/chaincore/tx/create/run-check.py collect python3 apps/android/chaincore/tx/create/collect-evidence.py android-gate-3
```

The gate copies the source to the CI box, waits for its shared lock, runs chaincore
`check` and Android `:app:assembleDebug`, then releases the process-owned lock.
Gradle is never invoked on do-box. No JS workspace is changed, so npm installation,
tests and typechecking do not apply to this task.

JUnit covers all five `squads/message.json` cases (both encodings, structural
message equality and resolved instruction equality), eleven relevant `ix.json`
cases, the remaining `tx.json` create-key case, and 21 independent SOL/SPL transfer
instruction vectors using direct vault authority. SPL token multisig authorities
use a separate account shape and are refused by the phone proposal entry point.
Refusal tests cover every truncated prefix, trailing bytes,
invalid headers/indexes/lengths, missing/duplicate/short tables, u16 data boundaries,
integer overflow, wrong transfer authorities, packet overflow, nonzero time locks
and extra phone signers. The existing A-04 tests continue to cover the other five
transaction vectors. Source preflight is only a layout/input check; JVM execution
is established by the CI-box gate receipt.

Final validation: `ANDROID-GATE PASS chaincore=272/272 app=OK duration=46`.
The task's 44 JVM tests all passed. `evidence/acceptance.json` pins the complete
gate log hash, the two owned JUnit XML hashes and case names, and the verified
source/input inventory. Its SHA-256 is
`604f66f32a232c36284045a60b9ba27e677faa75e83a93e4effd6c962961577f`.
This proves vector equality and a debug build; device signing remains an
integration responsibility.
