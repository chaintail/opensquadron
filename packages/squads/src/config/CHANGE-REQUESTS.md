# Web integration: Squads/Beet Buffer

Owner: web application shell / integration task. Scope: browser dependency
resolution and bootstrap, outside SQ-03's `packages/squads/src/config/**` ownership.

The pinned `@sqds/multisig` 2.1.4 calls Beet's u64 codec when deriving transaction
PDAs. Beet's `numbers.js` reads global `Buffer.from`; it fails if the host has no
Buffer. A focused Node experiment removed the host Buffer while keeping verified
account responses fixed, then called `createConfigProposal`. It failed at
`@metaplex-foundation/beet/dist/cjs/src/beets/numbers.js:62`, through `toU64Bytes`
and `getTransactionPda`. The unchanged native action control passed 11/11 tests.
The diagnostic log is `proof/browser-dependency.log`, SHA-256
`be592b2d3e7590b98f6ecec73706862793d9d76f4057a2b35a4f99102d6feb3c`.
The native control log is `proof/browser-control.log`, SHA-256
`707304e39290069bd8b57e73ab9ce9c68d087206d865256abe3c195a71a0c206`.
These preserve the diagnostic experiment; current acceptance is recorded in
`proof/acceptance.json`.

Configure the browser bundle so all SDK dependencies and the host use a compatible
Buffer implementation before signing builders run. Installing only the browser
Buffer as a Node global creates mixed native/browser Buffer instances and is not
a valid browser proof. No global mutation or dependency edit is included here.

Acceptance for the web owner: run browser creation, approval and config execution
with the two pinned discovery readers, confirm exact u64 amount bytes, and exercise
member removal with bundled allowance cleanup. This settles browser execution;
Node testkit results alone do not. No new package or frozen-contract change is
requested.
