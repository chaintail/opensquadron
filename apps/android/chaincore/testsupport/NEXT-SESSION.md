# A-00 handoff

Primary deliverable: the independent chaincore build, vector loader and hosted CI
job. Dependency F-01 is present. The remaining acceptance dependency is a first
hosted CI run; Gradle and Kotlin compilation are forbidden on this host. There is
no VM lease, paid service, live chain operation or running background process.

Secondary deliverable: the offline source/input preflight and hashed receipts.
Its checks cover the 12 area roots, JUnit discovery slots, package paths, committed
vector manifests and core fixture JSON. This is source/input evidence only.

Local result: 94/94 source/input checks pass across 12 vector files, 222 vector
cases and five core fixture files. Repository ownership, frozen-file, boundary,
product-text and secret guards pass. actionlint 1.7.7 accepts the workflow. Nothing
has been compiled and no JVM test has run; the green hosted-job acceptance is open.
The source/input inventory is `evidence/source-inputs.json`. The source check log
is `evidence/source-preflight.log`, SHA-256
`a097e3cd7bf550e360c9aed485bb810421ef070eb89fb73b22f7ceb0654d578a`.
The workflow lint log is `evidence/workflow-lint.log`, SHA-256
`be4b45abf7aa924a330a00549ae23096c7b79abd58121c20749ca7e39613fe8d`.

Next executable step on a CI runner: install Temurin 17 and Gradle 8.12.1, then run
the two wrapped commands in `README.md`. Confirm all 12 area tests and vector-loader
tests appear in JUnit XML. Confirm the reports/receipt artifact is retained. No
local compilation, remote or push is authorized by the A-00 brief.

No changes outside A-00 ownership are needed. A-01 includes this library as a
composite build; subsequent area owners add sources using the documented roots.
