# F-05 handoff

Primary deliverable: offline core decode vectors, authored independently of the
OpenSquadron decoder. Dependency: F-02's frozen contracts. No shared lease,
network service, paid API, chain transaction or funded key is needed.

Secondary deliverable: consumer compatibility comparison and a scoped Memo
registration change request, recorded in README.md and proof/consumer.json.
The decoder matches 92/95 actions; the three current Memo cases require DEC-01.
No F-05 code depends on that follow-up.

Acceptance commands and hashed receipts are in proof/acceptance.json.
The corpus manifest pins 95 cases and their hashes. The source generator runs
directly with Node 24. The workspace's existing gen script continues to generate
only squads vectors; core regeneration uses the explicit command in README.md.

Next executable step after integration: DEC-01 registers the current Memo
program address and rechecks all 95 instruction/action pairs. No process or
lease is left running. No remote or push is part of this task.
