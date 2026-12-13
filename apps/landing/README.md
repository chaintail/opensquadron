# OpenSquadron home page

The apex site `opensquadron.com` links to the separately deployed client at `app.opensquadron.com`. Only `site/index.html` belongs on Cloudflare Pages. The SVGs, styles and scripts are inline. This page neither contacts wallets nor reads a treasury.

## Check and stage

Use the project's Node version and root dependencies, with Playwright Chromium and WebKit installed. Run these commands from this directory. Set `CHROME_PATH` if using system Chrome.

```sh
node --test prepare.test.mjs
node check.mjs
```

The browser checks load local bytes at an intercepted origin, reject external requests and cover both motion settings at six widths. They exercise the first visit, keyboard focus, returning to the page, blocked session storage, minimum link sizes and a trial click on **Open app**. A WebKit rounding issue used to leave a transparent overlay above that link.

Record the printed SHA-256 together with the exact source revision. Pass that digest to the staging step, with a fresh directory outside the checkout.

```sh
stage="$(mktemp -d)/landing"
node prepare.mjs "$stage" "${EXPECTED_SHA256:?set the verified page hash}"
```

This creates a local directory containing one verified file. No credentials or network access are required.

## Release and rollback

Use the authenticated operator environment for the existing `opensquadron-landing` project. Record the current production deployment ID and hash, check the configured production branch and choose a distinct preview branch. Follow [Cloudflare Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/).

```sh
test "${PREVIEW_BRANCH:?}" != "${PRODUCTION_BRANCH:?}" &&
  wrangler pages deploy "$stage" --project-name=opensquadron-landing --branch="$PREVIEW_BRANCH"
```

Compare the preview URL's HTML against the recorded digest. Check first entry and return on a phone and verify the app, repository and Folio links. For an approved release, use the exact same staged directory with the confirmed production branch.

```sh
wrangler pages deploy "$stage" --project-name=opensquadron-landing --branch="${PRODUCTION_BRANCH:?}"
curl --fail --silent --show-error --compressed https://opensquadron.com/ | shasum -a 256
```

Compare the served hash and repeat the entry check. On mismatch or a broken link, restore the previous production deployment in Pages and verify its ID, digest and links. If needed, stage the previously recorded HTML from its pinned revision in a clean checkout, compare the original digest, and repeat preview and release. Keep DNS, wallet configuration, app files and the backend unchanged.
