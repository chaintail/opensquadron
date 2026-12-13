# iPhone wallet link rehearsal · G-I0

This offline check answers two questions. Do the SDK's proposed transactions match the frozen bytes? How much space does each take inside the iPhone app's encrypted wallet link?

It has **no live mode**. The generated file never accepts a wallet address, session, callback or transaction. It blocks remote hosting, added URL parameters and frames, and its content policy blocks network access. The page contains sizes and unsigned packet digests, with no usable wallet links. It cannot prove a device return or an on-chain result.

## Run locally

Use Node 24, the locked workspace dependencies, Python 3 and an installed libsodium library. The browser check also uses Playwright's Chromium and WebKit. From the repository root, run each command through the local job wrapper.

```bash
out="$(mktemp -d)/iphone"
node --test --test-concurrency=1 tools/gates/i0/rehearsal.test.mjs
node tools/gates/i0/build.mjs "$out"
node tools/gates/i0/browser.mjs "$out"
```

Open `iPhone.html` directly from the new directory. The file is deterministic for fixed inputs. Its companion `measurements.json` records the file digest and observed minimum and maximum lengths. Those ranges can change when ephemeral encryption keys and nonces change. Neither file stores plaintext transactions, signatures, key material or wallet sessions. Keep the output private. No gate-result file is created.

## Reading the result

The app's own default limit is 2,048 ASCII characters for either wallet, measured after encoding. It is separate from the transaction packet limit. The table uses a synthetic 234-character session and conservative maximum encoded lengths. A real token is opaque and can have a different length.

| Example | Unsigned bytes | Phantom characters | Solflare characters |
| --- | ---: | ---: | ---: |
| Legacy approval | 245 | 1,096 | 1,098 |
| Two SOL payments | 581 | 1,723 | 1,725 |
| Two USDC payments with one new account | 752 | 2,041 | 2,043 |
| Four USDC payments with four new accounts and a 64-byte memo | 1,035 | 2,570 | 2,572 |
| Large version 0 execution | 1,137 | 2,760 | 2,762 |

The two-USDC example has little margin. Raising the synthetic session to 384 characters puts it above the limit. The four-payment case exceeds the limit even with the 23-character test session. The remedy for an unsent payment is to check for an existing submission and then recreate the *whole* draft in the trusted web app if needed. Verify every amount, address, token account, rent charge, fee and the total. If a proposal already exists, open that exact proposal. Never split payments automatically or sign a replacement while the first outcome is unresolved.

## What is measured

- The existing [gate builder](../../gate-server/README.md) constructs the legacy approval and version 0 executions without RPC access. Five cases match the frozen SDK wire and message bytes, including lookup-table and ephemeral-signer variants. A synthetic stored account with 24 destinations supplies the 1,137-byte execution stress case. The app's Send editor allows four payments.
- Three [iPhone proposal fixtures](../../../apps/ios/ChainCore/Sources/Tx/Tests/PaymentWire.swift) supply realistic Send sizes. Their off-curve synthetic creator is replaced in memory with the on-curve **public** vector payer. The tool checks that only those 32 bytes changed and compares the stored message and memo to the original. None of the examples establishes membership or eligibility.
- The check follows the [native bridge](../../../apps/ios/App/Wallet/WalletDeeplinkProtocol.swift), [Phantom signTransaction](https://docs.phantom.com/phantom-deeplinks/provider-methods/signtransaction) and [Solflare signTransaction](https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/signtransaction). The model uses the size of the [documented Phantom session structure](https://docs.phantom.com/phantom-deeplinks/handling-sessions) for both wallets as one controlled comparison. The other lengths are stress inputs. No real token is decoded.
- Each of 27 packet and session pairs gets eight fresh X25519 peer pairs. As in the native bridge, the fixed preflight nonce and a fresh request nonce each encrypt sorted JSON containing a Base58 transaction and synthetic session. The check opens each box, rejects tampering and counts both providers' percent-encoded links without opening them. This exercises 432 authenticated boxes and 864 URL lengths. The page uses a deterministic upper bound for the Base58 fields. The check fails if the observed classification differs.
- `verifiedReturn` accepts only issued packet objects with one canonical signature slot. It requires exact message bytes and verifies the returned Ed25519 signature against the pinned payer. The public [RFC 8032 verification vector](https://www.rfc-editor.org/rfc/rfc8032#section-7.1) provides a positive control for the primitive. The packet tests use invalid returns. No valid signed Solana transaction was produced or accepted here.

The [device checklist](CHECKLIST.md) separates the future, authorized Safari test from these measurements. A Safari HTTPS callback differs from the native app's custom-scheme return, so measure its actual request separately.
