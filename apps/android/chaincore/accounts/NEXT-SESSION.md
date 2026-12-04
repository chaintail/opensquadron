# A-03 handoff

Primary deliverable: native Squads account decoders and exact SDK JSON output.
Second deliverable: full-corpus JVM coverage, malformed-input tests and an
offline source/input preflight. Changes stay under the A-03 ownership glob.

The complete 30-case account corpus is wired into the existing chaincore CI
job, including the five required account types and four ancillary types.
No JavaScript workspace changes, installation, live RPC or transactions are
needed. No Gradle or Kotlin compiler is permitted on this host.

Critical path: CI must compile and execute `AccountsVectorTest`, then run
`chaincore check`; the exact wrapped commands are in README.md. The scarce
resource is the CI runner, not a local VM or device lease. No live processes,
lease state or remote operations belong to this task.

Local source checks can verify source layout, oracle hashes and mutation
offsets only. They cannot settle the acceptance: `accounts.json` vectors
passing in the chaincore CI job remains unchecked until CI runs. No changes
outside the owned area are currently needed.
