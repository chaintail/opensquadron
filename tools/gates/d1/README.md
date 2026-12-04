# G-D1: squadron discovery on public endpoints

`probe.mjs` runs both discovery methods of `packages/squads/src/discover` for the rig key (`proof/rig.json`) on each endpoint and writes `proof/gates/d1.json`, the file `discoveryPlan` reads. Reads only: no key file is loaded and nothing is sent.

```
node tools/gates/d1/probe.mjs                     # the two public endpoints in proof/rig.json
OPENSQUADRON_KEYED_RPC_URL=<url> node tools/gates/d1/probe.mjs   # also a keyed endpoint
node --test tools/gates/d1/core.test.mjs
```

What it measures, per endpoint:

- each method alone (`signature-history`, `member-offset`), three runs, with retries off so a refusal is recorded as the refusal; the multisigs found against the two the rig key belongs to (R1, R2), the status of every request, latency and rate-limit headers;
- a burst of 5, 20 and 60 parallel `getSlot` calls for the endpoint's refusal point.

The top-level `order` is the order SQ-05 uses on an endpoint the file does not name; an entry under `endpoints.<host>` overrides it for that host. Limits are left at the defaults in `gate.ts`: refusals on a shared public endpoint depend on other traffic from the same address, so they are recorded per run and not turned into limits.

The keyed endpoint is left: it is measured only when `OPENSQUADRON_KEYED_RPC_URL` is set, and the file then records its host name, never the URL.
