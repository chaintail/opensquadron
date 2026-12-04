# F-03 handoff

Primary deliverable: committed Squads v1 address, account, instruction, message
and unsigned transaction vectors. This unblocks the native codec thread
F-03 → A-02/A-03/A-04 and the shared-code consumers SQ-01, SQ-02, DEC-01 and
G-JS0. Its only implementation dependency is F-01's installed workspace shell.

Secondary deliverable: the consumer format and encoding guide in README.md,
including SDK capability findings and the limits of serialization evidence.

No lease, RPC, funded account, metered API or network listener is needed.
There are no live jobs or cleanup pointers to release.

The remaining acceptance dependency is the missing `gen` script in the frozen
`packages/vectors/package.json`. F-03 must not edit that path. The owner should
add `"gen": "node src/squads/generate.ts"` and run the exact acceptance command
listed in README.md. Until then, direct generation plus the workspace tests and
typecheck provide execution evidence; the exact npm acceptance command fails.

The local `vectors-v1` tag identifies this corpus. The brief requires no remote
and no push. No chain execution or device result is claimed by these files.
