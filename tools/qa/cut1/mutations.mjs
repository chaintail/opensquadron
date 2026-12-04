// Each mutation alters one input or one production expression in a fresh child process only.
export const mutations = [
  {
    id: 'agent-vote-bit',
    target: 'tools/qa/cut1/security-fixture.ts',
    before: 'const agentPermissionMask = 1;',
    after: 'const agentPermissionMask = 3;',
    test: 'agent permission bit: Initiate-only cannot approve, reject, cancel or execute',
    instrument: 'LiteSVM Squads binary; stored membership mask and four transaction results',
  },
  {
    id: 'hidden-authority',
    target: 'packages/decode/src/core/builtins.ts',
    before: '[riskFlag("AUTHORITY_CHANGE", { account, authorityType: String(authorityType), to: to ?? "none" })]',
    after: '[]',
    test: 'hidden authority change: stored transfer bundle exposes every SetAuthority danger',
    instrument: 'SDK-encoded compact vault message; decoded action and complete danger flag evidence',
  },
];
