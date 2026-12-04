# ChainCore test support

ChainCore is a dependency-free Swift package for iOS 16 and macOS 13, using
Swift tools 5.9 or later. The exported library is `ChainCore`. XCTest runs on
the Mac build machine (`dev-mac`) without an iPhone, signing identity, wallet,
RPC or API key.
Python 3 is required by the receipt runner.

From do-box, the iOS gate copies a worktree to the Mac and runs the suite
there (see `ops/dev-mac/README.md`):

```sh
ops/dev-mac/ios-gate.sh ~/code/opensquadron-wt/<task> <task>
```

From the repository root on the Mac, run:

```sh
python3 apps/ios/ChainCore/Tests/Support/check.py preflight
apps/ios/ci/test.sh
```

The second command runs `swift --version`, then `swift test --package-path
<checkout>/apps/ios/ChainCore --scratch-path <output>/build
--disable-automatic-resolution`. Additional script arguments are passed to
`swift test`, for example `apps/ios/ci/test.sh --filter VectorLoaderTests`.
Use the unfiltered invocation for acceptance. A direct invocation also works:

```sh
cd apps/ios/ChainCore
swift test
```

The runner prints one PASS or FAIL line with counts, duration, log SHA-256,
receipt path and receipt SHA-256. Logs, receipts and build products default
to a fresh temporary directory. Set `CHAINCORE_TEST_OUTPUT` to an absolute
directory to retain them elsewhere. On failure, inspect the first error and
up to 40 nearby log lines. The script refuses to run Swift outside macOS.
The preflight works on this Linux host and never invokes Swift.

The six area harness tests cover test discovery for Rpc, Accounts, Tx, Core,
Decode and Model. They have empty bodies; they assert no codec behavior.
Five loader tests read the committed PDA oracle, decode every vector data
file, preserve exact decimal strings, and exercise invalid paths, missing
files, invalid JSON, missing roots and symlink escapes. The current full
suite runs 11 tests; the first compiled run on the Mac (Swift 6.2.1, Xcode
26.1.1) passed all 11 through the iOS gate.

`VectorLoader` belongs to the `ChainCoreTestSupport` target, which is not an
exported product or a dependency of ChainCore. Tests import that module and
call `decode("squads/pda.json", as: SomeDecodableType.self)` or `data(...)`.
They read `packages/vectors/out` from the checkout without copying vectors
into an app resource bundle. Callers provide their Decodable types, so no
contracts or financial models are redefined here. Core fixture files are
parsed by the source preflight; generated model loaders belong to I-10.

Root discovery uses `OPENSQUADRON_REPO_ROOT` when supplied; the script sets
it to its own checkout. Otherwise the loader walks up from `#filePath`,
independently of the working directory. An explicit `repositoryRoot` URL is
available for isolated loader tests. No environment override is used in the
app's signing path.

Future owners add production Swift files under `Sources/<Area>` and tests
under `Sources/<Area>/Tests`. The manifest automatically includes production
files in ChainCore and creates a separate XCTest target for each area's test
directory, depending on ChainCore and ChainCoreTestSupport. Before any
production source exists, a single file in `Support/Scaffold` lets SwiftPM
emit the empty ChainCore module. That file is excluded automatically when
production sources arrive. This layout keeps later tasks within their own
globs without requiring shared manifest edits.

No G-JS0 route is selected here. I-02 owns the implementation that reads that
gate result. No chain call, transaction, app screen or signer is included.

The committed source preflight receipt is `evidence/preflight.json`. It
records 17 JSON vector files, 13 vector data sets containing 250 cases, five
core fixture JSON files, six area harnesses, Bash syntax and ShellCheck.
This is source evidence only; the preflight never invokes Swift. The compiled
run is the iOS gate on the Mac, whose log and `swift.json` receipt stay in the
gate's run folder there.
