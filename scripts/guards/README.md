# Repository guards

Run from the repository root with Node 24. These scripts use Git and Node built-ins; they do not access the network or send transactions. No workspace manifest changes are required.

```sh
scripts/guards/run-job /tmp/f08-acceptance -- node --test scripts/guards/guards.test.mjs
scripts/guards/run-job /tmp/f08-pr -- scripts/guards/all --base origin/main --head HEAD --task F-08
```

Each executable also runs independently:

| Command | Rejection codes |
| --- | --- |
| `check-ownership` | `OWNERSHIP_FOREIGN`, `OWNERSHIP_UNOWNED`, `OWNERSHIP_OVERLAP`, missing or unknown task |
| `check-frozen` | `FROZEN_FILE` |
| `check-boundaries` | `BOUNDARY_SERVER_IMPORT`, `BOUNDARY_CLIENT_SECRET`, `BOUNDARY_DEEP_IMPORT`, `BOUNDARY_RUNTIME_DEPENDENCY`, unchecked computed or absolute import |
| `text-gate` | `TEXT_FOREIGN_BRAND`, `TEXT_FORBIDDEN_COPY`, `TEXT_RELEASE_FIXTURE`, packed or empty release output |
| `secret-scan` | `SECRET_KEY_ARRAY_64`, private key, provider token, literal credential or credential URL |

`all` runs all five. Exit status is 0 for a pass, 1 for policy violations and 2 for invalid inputs. Every diagnostic includes its instrument and path. Secret values are redacted. A Git reference that cannot be resolved fails the run.

## Pull request inputs

`--base REF` resolves the merge base against `--head REF` (HEAD by default). With `--head`, paths and contents come from that commit, regardless of the checkout. Without it, guards include tracked working changes and untracked files. Rename sources and destinations are both checked. Deleted files remain subject to ownership and frozen-file rules.

The base defaults to `GUARD_BASE`, then `main`. The task defaults to `TASK_ID`, then the `task/<id>` branch name. CI should always supply the base, head and task explicitly from trusted pull request metadata, and fetch enough history to resolve the merge base. There is no network fetch inside a guard.

Ownership permissions come from the base commit's `OWNERS.md`; editing the proposed ownership records cannot grant permission to the same pull request. Overlap checks cover both versions, across and within owners, including paths that do not yet exist. The supported glob language is literal characters, `*`, `?` and `**` as a whole path segment. Unsupported syntax fails closed. `owner:<id>` records name no path. These checks do not invent ownership exceptions for integration tasks; the steward must resolve such assignments in the task graph.

On non-task branches such as `dev`, and on detached CI checkouts with no task supplied, ownership checks the whole inspected tree against the current `OWNERS.md`. `--whole-tree` selects this mode explicitly on any branch; the offline verifier always supplies it. Every tracked or untracked inspected path needs an owner, and overlap checks still apply. This mode never silently skips ownership because a diff is empty. The PR job passes the originating task on detached task checkouts. Task branches and explicit task IDs continue to use base-commit permissions, including rejection of unknown task IDs.

Only `check-frozen` honors the exact `contract-cr` label. Pass each trusted label using `--label LABEL`; a branch name, source file or environment variable cannot supply approval. That label does not grant ownership or bypass another guard. Frozen paths include contracts, vector outputs, design tokens, root and workspace manifests, and the root lockfile.

## Client boundaries and release output

Boundary checks inspect imports, re-exports, literal dynamic imports and require calls throughout application and package source. Workspace paths must use their declared public exports. Type-only imports are allowed in packages without runtime dependencies; their manifests are checked too. Node test and build tools can use Node APIs. If client code imports a test tool, the client dependency walk checks that tool as well.

The browser dependency walk starts at web production source and the agent/MCP public entries. It rejects server exports, server application paths, Node built-ins, server libraries and secret names, including indirect re-exports. Unchecked computed loads in client code are rejected; `import.meta.glob` registration remains supported. This is a source policy check, not a claim that a bundle has executed. The import lexer does not resolve arbitrary bundler plugins, custom aliases or code generated outside the inspected source.

Product source rejects the prohibited prior-product names/hosts and unfinished-screen copy. Tests, recorded inputs and legal documentation remain available outside product source. A release check must also supply the actual outputs:

For JavaScript and TypeScript, the text gate checks string literals, template fragments, expressions inside templates and markup text. It recognizes regular expressions in expression positions, including escaped slashes and quoted character classes. A DOM property key such as `placeholder` is allowed. Its displayed value and both sides of a conditional expression still count as copy.

An embedded original script can include comments and private local variables erased during bundling. The gate checks script references such as loader paths, object keys and property lookups, plus the original path and recorded identities. It still checks generated bytes for fixture markers, including unminified references. The scanner is lexical and does not execute code or infer strings assembled at runtime.

Provider-owned identifiers have exact, path-scoped entries with reasons in `text-allowlist.json`. Source literals must match the entire listed value. Documentation exceptions match the listed markup or full URL; neither a provider module nor the word itself is exempt from copy checks elsewhere.

```sh
scripts/guards/run-job /tmp/f08-release -- scripts/guards/text-gate --base origin/main --head HEAD --release apps/web/dist
```

Repeat `--release PATH` for each output tree. Relative paths resolve from the inspected repository. Native APK/IPA and ZIP/GZIP outputs must be unpacked first; packed or empty outputs fail. The gate inspects UTF-8 and UTF-16 strings, fixture references and distinctive multisig/memo strings drawn from repository JSON fixtures, including minified copies. Do not claim a release was inspected when no `--release` path was supplied. Runtime-injected data and encrypted or otherwise transformed strings require separate release evidence.

For web bundles, supply their version-3 source maps in the release tree. The gate scans first-party `sourcesContent` and generated spans attributed to our modules; only dependency sources under a `node_modules/` path count as third-party. Our `@opensquadron` modules remain first-party there, including generated copy; their nested third-party dependencies keep vendor attribution. Mapping spans continue across multiline literals until the next mapping. Explicitly unmapped spans and prefixes are inspected. Provider exceptions keep their original module path in generated code. Chunk filenames grant no exception: JavaScript without a map is scanned in full. Missing referenced maps, malformed maps and invalid mapping segments fail closed. Embedded data-URL and indexed source maps are unsupported and fail closed. Bundler provenance must correspond to the supplied output; this check does not authenticate source-map claims.

## Secret scanning and evidence

The default secret scan checks the proposed changes and every commit since the base, including credentials deleted by a later commit. `--history` additionally checks every reachable commit, including the base. Detection covers literal 64-byte integer arrays, PEM private key headers, common provider tokens, named credential literals and credential URLs. The reviewed non-secret patterns in `secret-allowlist.json` are pinned by path, whole-file SHA-256 and finding code; changed files lose their exception. It is a deterministic heuristic scan; it does not claim detection of every possible credential encoding. Symlinks fail closed during source/output inspection.

`run-job RECEIPT_PREFIX -- COMMAND ...` retains stdout/stderr in a log, writes command, exit code, counts, duration and SHA-256 into a JSON receipt, verifies the log hash and emits one summary line. When a job fails, inspect only the first error and its nearby lines. The offline acceptance suite creates isolated Git repositories and never uses a chain endpoint.
