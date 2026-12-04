# DEC-01 handoff

## DEC-FU follow-up

Primary deliverable: current Memo deployment and default-registry Percolator
decoding. Focused regression coverage passes all 95 core vectors and all 28
Percolator vectors, plus malformed wire/account checks. Secondary deliverable:
offline evidence and the venue-owner change request in `FOLLOWUPS.md` and
`CHANGE-REQUEST.md`. Jupiter's unchanged venue decoder matches all 12 vectors.

Dependencies are the merged F-05/F-10/F-12 vector corpora and existing frozen
contracts. No VM, lease or network service is needed. Root typecheck, all 186
decode workspace tests and the repository-wide offline verifier pass. Pinned
results are in `proof/dec-fu/evidence.json`; its sidecar records its SHA-256.
Both lane deliverables are complete, with no live process or blocked local
dependency. The next executable step outside this lane is the separate
venue-percolator owner change described above; this lane must not modify that
package. No push or remote is authorized.

## Original DEC-01 handoff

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
