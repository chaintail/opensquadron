# Web signing bundle: SDK compatibility shims

Owner: web shell / web integration. Requested paths: browser bundler configuration
and bootstrap outside `packages/squads/src/create/**`. No contract or dependency
version change is requested.

The pinned Squads SDK imports Beet, which imports `assert` and `util`. A browser
bundle without compatibility shims fails during module initialization with
`ReferenceError: process is not defined` in `util/util.js:109`. Beet also uses
unqualified `Buffer` when serializing arguments. The web Vite configuration
currently supplies neither shim. SQ-03 already records the related Buffer
dependency in `packages/squads/src/config/CHANGE-REQUESTS.md`.

The initial browser-runtime log is
`proof/browser-sdk-red.log`, SHA-256
`d569a8aacc0cf78b9984532797aeab7048d8165223b0e9499fdf4c79ed69d1c2`.
The unchanged native creation control passed 47/47:
`proof/browser-native-control.log`, SHA-256
`f054e86308b721ad959456a395253a06b618e019d6e6504f1aaf1b8058fc7471`.

Configure consistent browser Buffer and process shims across SDK dependencies
before a web signing builder loads. `support/browser-polyfills.ts` is injected
only into the isolated test bundle; it is not imported or installed by the
production package. The test's small process object covers this creation path,
not every dependency's process API. The web owner chooses the complete app
configuration. No host globals or out-of-scope files were changed here.

Acceptance for web integration: execute creation through the actual web bundle
and wallet with the configured shims; check the exact create signature survives
the wallet round trip, default lock and vault-0 collector, and two-endpoint
ProgramConfig reads. The VM bundle test plus local chain signature verification
is evidence for the builder with shims, not a browser-wallet device pass.
