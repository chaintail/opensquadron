# @opensquadron/ui-tokens

The one token file behind the web, Android and iOS themes, and the generators that turn it into code.
The design profile, `docs/design/profile/DESIGN-PROFILE.md`, names every value and gives its rules.

```
npm -w @opensquadron/ui-tokens run build              # out/tokens.css, out/Tokens.kt, out/Tokens.swift
npm -w @opensquadron/ui-tokens run build -- --check   # exit 1 if an output differs from tokens.json
node packages/ui-tokens/src/cli/assets.ts [--check]   # brand/ (mark, signer glyph, app icon) and the profile tables
npm -w @opensquadron/ui-tokens test
```

- `tokens.json`: values under role names. A new direction changes values here and nowhere else.
- `out/`: generated, committed. Web imports `@opensquadron/ui-tokens/tokens.css`; Android adds
  `out/Tokens.kt` (package `opensquadron.ui.tokens`) to its sources; iOS adds `out/Tokens.swift`.
- `fonts/`: Archivo and Martian Mono (SIL OFL 1.1), WOFF2 for the web and TTF for the phones.
- `brand/`: generated from the mark paths and colour roles. `android/` mirrors `res/` folders.
