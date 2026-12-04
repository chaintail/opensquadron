# G-J1 continuation

Primary deliverable: mainnet keeper increase, entire-position decrease,
unfillable refund, then vault sweep and a verified proof file.
Dependencies: funded rig key, public Solana and PublicNode RPCs, Jupiter keeper.
No VM lease or server port is used. Gate process lock is owned by this folder.
Secondary deliverable: offline cap, endpoint Stop, request encoding, local
Squads execution checks and replayable evidence verification.

Always read state.json before any live command. Do not discard an unresolved
signature or recreate RJ. A run uses only the authorized rig key; its material
must never enter logs or a receipt. Full command output stays in receipts;
job.mjs emits one summary line. Read at most 40 lines around an error on FAIL.

The final handoff details and current live-process state are appended after
acceptance completes. No changes outside tools/gates/j1/** and
proof/gates/j1.json are authorized. No push or remote operation is authorized.

Final state: the mainnet flow completed, every request is terminal, the
Position size is zero, and vault USDC is zero. The vault retains only its
650,240-lamport rent floor. RJ is
BEYZ1XfqVTJQSSqoRpTMCjc6qTZ8Gv8T3xtMu8SVNWFZ and its vault is
DR4J9TTGmb9hJxL6mnd773KHLk7VSLnhVNTui9qJoGBa.
The keeper refunded the unfillable request in 1 second, filled the increase
in 1 second and filled the decrease in the same block-time second. These are
finalized block-time differences, with one-second resolution.
Net attributed rig outflow: 5,486,640 lamports and 19,545 USDC atoms. This
includes 112,000 lamports in our transaction fees; the rest of the SOL is
account rent recorded in proof/gates/j1.json. The rig's initial balance in
the first keyless preflight differs from the live-run initial balance because
other authorized tasks use the same rig. The ledger attributes only our own
transaction deltas.

No live process, pending signature, port binding or lease remains. No change
request is required. Offline gate tests, the venue workspace tests, root
typecheck, repository guards and the gate's dual-RPC verifier passed. The read-only market-byte preflight
stopped before sending; its successful control and diagnosis are retained.
The optional repository signature verifier hit HTTP 429 at the public Solana
endpoint. The frozen driver was retried against the other permitted public
endpoint and passed all 31 signature assertions. Its result is in
repository-verifier-control.json. No shared verifier changes were needed.
Next executable step, if auditing: run the read-only verifier from README.md.
Do not send another trade to refresh this completed proof.
