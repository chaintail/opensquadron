# @opensquadron/ui-tokens

The one token file behind the web, Android and iOS themes, and the generators that turn it into code.
The design profile, `docs/design/profile/DESIGN-PROFILE.md`, names every value and gives its rules.

```
npm -w @opensquadron/ui-tokens run build              # out/tokens.css, out/Tokens.kt, out/Tokens.swift
npm -w @opensquadron/ui-tokens run build -- --check   # exit 1 if an output differs from tokens.json
node packages/ui-tokens/src/cli/assets.ts [--check]   # brand/ (mark, word mark, signer glyph, app icon) and the profile tables
npm -w @opensquadron/ui-tokens test
```

- `tokens.json`: values under role names. A new direction changes values here and nowhere else.
  Top-level `color` and `elevation` hold the night palette; `day` holds the day palette under the
  same paths. `tokens.css` puts night on `:root`, day under `prefers-color-scheme: light`, and
  `data-theme="day"` or `data-theme="night"` on the root forces one. Kotlin and Swift carry
  `OsColor`/`OsColorDay` and `OSColor`/`OSColorDay` (and the same for elevation).
- `out/`: generated, committed. Web imports `@opensquadron/ui-tokens/tokens.css`; Android adds
  `out/Tokens.kt` (package `opensquadron.ui.tokens`) to its sources; iOS adds `out/Tokens.swift`.
- `fonts/`: OS Sans (Lato subset, SIL OFL 1.1), OS Mono (DejaVu Sans Mono subset, Bitstream Vera
  licence) and Archivo for the word mark (SIL OFL 1.1); WOFF2 for the web and TTF for the phones.
  `fonts/README.md` gives sources, renames and checksums.
- `brand/`: generated from the mark and word mark paths and the colour roles; `-night` files carry the
  night ink. `android/` mirrors `res/` folders.
