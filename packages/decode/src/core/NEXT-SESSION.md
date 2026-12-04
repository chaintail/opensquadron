# DEC-01 handoff

Primary deliverable: core instruction registry and stored-message decoding.
Dependencies F-02 contracts and F-03 Squads vectors are present. No shared VM,
lease, network service, paid API or funded account is required or in use.

Secondary deliverable: offline acceptance evidence and integration guidance in
`README.md`, with the upstream MIT notice preserved. Both deliverables are
complete. No live processes or blocked dependencies remain.

Acceptance: `npm -w @opensquadron/decode test` covers contract fixture actions,
all five message vectors in both encodings, a registered lookup-loaded program,
malformed inputs, exact u64s, both token programs and danger flags.
`npm run typecheck` checks every workspace. The pinned receipts and input/source
hashes are in `proof/acceptance.json` and its SHA-256 sidecar in this folder.

The next executable step is integration through `@opensquadron/decode` using
`decodeInstructions` or `decodeStoredMessage`. Supply verified lookup tables and
token metadata from the caller's independent-endpoint reads. Follow-on DEC-02,
DEC-03 and DEC-04 retain their separate ownership. Stake, Vote and loader calls
retain raw actions where contracts lack a matching kind, with authority danger
flags preserved; unsupported token extensions remain unknown. No contract or
dependency changes are requested by this task.

The task brief requires a local DEC-01 commit and prohibits pushing or creating
a remote. Signing-path cross-family review and QA-03a belong to the repository's
later review tasks; the offline checks here establish decoding behavior only.
