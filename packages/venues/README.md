# Venue registry

`createVenueRegistry({ venues, readGateFile })` accepts complete `PerpsVenue`
adapters and a reader for current gate-file text. The package entry is browser
compatible; it imports no filesystem modules, adapter implementations or test data.
Pass a browser fetch reader or a server filesystem reader appropriate to the host.
Paths supplied to the reader are relative to the repository or published proof root.
A missing file returns `null`; I/O failures may reject. Both keep trading disabled.

The registry exposes the three contract ids in `ids`, registered adapters in
`list()`, an adapter through `get(id)`, and `status(ctx, id, vault?)`.
Unregistered ids have a read-only status and a reason; `get` returns `undefined`.
Duplicate or unknown ids are rejected. Registered adapters preserve every required
and optional contract method, including method receivers.

| Venue | Required gate file | Gate id |
| --- | --- | --- |
| Jupiter | `proof/gates/j1.json` | G-J1 |
| Percolator | `proof/gates/p1.json` | G-P1 |
| Phoenix | `proof/gates/x1b.json` | G-X1b |

Gate readers return JSON text containing this summary alongside the detailed gate
evidence (signatures, compute measurements, account ownership and returned capital):

```json
{
  "gate": "G-J1",
  "status": "fail",
  "reason": "The keeper refused the vault request twice"
}
```

`status` is exactly `pass`, `fail` or `skipped`. An optional `reason` must be a
nonempty string. Gate identity must match the required file. Unknown, missing,
unreadable or malformed results cannot enable trading. A `kind: "simulation"`
record cannot satisfy a live gate. G-J0, G-P0, G-P0b, G-X0 and G-X1a are insufficient.
The file is read again on every status call, including after a previous pass.

A gate pass permits trading only when the adapter also reports `ok`, `tradable`
and `closePath`, plus `onboarded: true` when required. Reasons, program pins and
the other runtime fields remain available. A passing Percolator proof never
overrides its current close-path refusal. Gate evidence does not replace live
pin, feed-age or close-path checks in the adapter.

Market, quote and position reads remain available when a gate fails. Builders,
decoders, settlement and onboarding are forwarded unchanged. Callers must consult
the wrapped status before offering a trade; the registry does not turn a read-path
gate into authority for a signature. Signing-path accounts still require independent
two-endpoint reads on the signing device.

Run `npm -w @opensquadron/venues test` for offline acceptance. The shared helper
`test/conformance.ts` exercises contract schemas, exact decimal strings, vault
ownership, open/close and optional builders, instruction/action agreement, prelude
separation, settlement shapes, malformed decoding and typed error reasons. The
fake adapter covers synchronous and keeper settlement; mutation tests demonstrate
rejection of mismatched builder claims, numeric money, foreign owners and unsafe
decoders. It makes no chain execution or live-venue claim.

Concrete adapters are injected because the sibling packages at this task's base
do not yet export complete `PerpsVenue` objects. Integration must supply those
objects and serve the same gate records to browser and server readers. See
`CHANGE-REQUEST.md` for the gate-producer handoff.
