# Fresh checkout rehearsal

Run this from a clean local branch on Linux x86-64 with Git, Docker, Node 24 and a local `main` branch. Use a non-root account with Docker access. The checkout needs the repository's ordinary npm cache entries and Playwright's pinned headless Chromium. These preparation commands use the network.

```sh
npm ci
npx --no-install playwright install --only-shell chromium
docker build --pull=false -t osq/verify-node24:tools - < tools/proof/readme-run/Dockerfile.tools
```

The Docker build gets just the Dockerfile on standard input. It prepares the Node, Git, Python, YAML, font and browser libraries in a reusable image. It has no project files.

```sh
tools/proof/readme-run/run.sh
```

The rehearsal creates a Git bundle for the selected commit and its baseline. It copies the public npm archives selected by the lockfile, validating their integrity first. All three containers run as the current user with external networking disabled. The first clones the bundle, checks out that commit and installs dependencies from scratch. The second uses the matching Playwright shell to run `npm run verify -- --offline` and build the static web app. The last runs both services on container loopback, checks API health, opens the demo overview and navigates to proposals at 1280 × 800 and 390 × 844.

This exercises the recorded demo and a new local database. It does not test public RPC availability, real wallet signatures, hosted sign-in, deployment or native clients. The rehearsal removes its temporary checkout and stops its containers on exit. Its final line gives the evidence directory and SHA-256 digest of the file list. Check the saved logs with `sha256sum -c SHA256SUMS` inside that directory.

Set `QA08_RESULTS` to an existing output directory outside the checkout. Use `QA08_CACHE` for a nonstandard npm cache, `PLAYWRIGHT_BROWSERS_PATH` for a separate browser cache and `QA08_IMAGE` for a prebuilt compatible image. Keep credentials out of the test environment. The script never reads the host's npm configuration or a real wallet.
