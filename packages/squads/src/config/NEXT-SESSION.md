# SQ-03 handoff

Primary deliverable: all seven config actions, config execution and atomic
spending-limit cleanup for removed members. Secondary deliverable: integration
usage, signing-path constraints and pinned verification receipts.

Implementation stays in `packages/squads/src/config/**`. The public entry is
`createSquadsConfigBuilders` through `@opensquadron/squads`; method inputs and
outputs are the frozen contracts. Member removal requires two independent,
single-endpoint discovery readers matching the signing RPC pair. No dependency,
manifest, contract, shared entry or sibling-area file was changed. Web integration
needs the Buffer setup and browser validation described in CHANGE-REQUESTS.md.

Final validation: focused testkit acceptance, the complete squads workspace
tests, root typecheck and repository guards. See `proof/verification.json` for
commands, counts, log hashes, receipt hashes and source hashes. The tests use
the existing testkit's pinned program inputs. No real-network transaction,
external API call, key, shared lease or listening port was used.

Critical path: local implementation and acceptance are complete once those
receipts pass. No live process or blocked dependency remains. Next executable
step for the integration owner: construct the factory with the signing RPC and
two pinned readers as shown in README.md, then review the complete prepared
action list before hold-to-confirm. Wallet/device and leader acceptance remain
outside this package's local evidence. No remote or push is authorized by the
task brief.
Browser signing integration is a follow-up dependency for the web owner, not a
claim established by this task's Node acceptance.
