# SRV-05 handoff

Primary: polling watcher, durable notification outbox and offline LiteSVM acceptance.
Secondary: device router, real provider wire serializers and the integration guide.
Dependencies: SRV-01 core SQLite/auth/router discovery, SQ-01 proposal reader, DEC-04 shared wording.
No shared VM lease or external API quota is needed for the offline acceptance.

Owned paths are `apps/server/src/watcher/**` and `apps/server/src/notify/**`. No frozen files,
manifests, dependencies or sibling routes are changed. All checks use `watcher/verify.py`; evidence
contains pinned input hashes and full logs remain under `/tmp`. Follow the wrapper's one-line
summary; read only the first failure context or final forty log lines if a check fails.

Critical path after this task: integration owner mounts the device router under `/v1` via a new
`src/routes/devices/index.ts` and starts/stops one runtime in core, draining it before SQLite closes.
See README.md for the exact composition API. Those paths are outside SRV-05 ownership and are a
change request, not an implemented production integration. Live Telegram/FCM/webhook delivery waits
on provider credentials and configured destinations. APNs belongs to SRV-10.

No persistent service, timer, listener, VM lease or cleanup state is left running by this task.
The full guard reports three existing CoinGecko text violations (`README.md`, `index.ts`, `smoke.ts`)
on both the current checkout and untouched main; the market owner must correct them. The guard
comparison receipt checks that SRV-05 introduces none. Offline server tests and root typechecking
are the acceptance commands. Run fresh wrapped checks only after changes to their pinned inputs.
Next executable step after handoff: integration owner applies the wiring change request above,
then validates configured live provider destinations. Commit locally on task/SRV-05; do not add a
remote or push. Final evidence and the local commit identify the delivered implementation.
