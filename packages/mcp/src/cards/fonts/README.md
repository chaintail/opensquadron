# Card fonts

The faces a card inlines, cut from the shipped Onyx fonts in `packages/ui-tokens/fonts` (see the README
there for sources, copyright and the renaming the licences require). A card template inlines fonts as
base64; the full Onyx set is about 506 kB of base64, so a card carries these subsets instead and stays
under `CARD_FONT_MAX_BYTES` (155 000).

- Faces: OS Sans Light 300, Regular 400, Semibold 600, Bold 700 and OS Mono Regular 400, the weights the
  card's type roles use. `template.ts` (`usedFaces`) reads them from the tokens on every build and fails
  when a used face has no subset here; OS Sans Black, OS Mono Bold and Archivo are not inlined.
- Coverage: Basic Latin, Latin-1, thin and narrow no-break spaces, en and em dashes, curly quotes, bullet,
  ellipsis, up and down arrows, minus U+2212, less-or-equal and greater-or-equal (206 code points,
  `coverage.json`, read back from each file). `cards.test.ts` checks every character the fixture states
  render against it.
- Built with fontTools 4.57 and brotli by `python3 packages/mcp/src/cards/fonts/subset.py` (run from the
  repository root): hinting dropped, the browser's default layout features plus `tnum` kept, name
  records kept. The output is byte for byte the same on every run.
- Licences: OS Sans is Lato under the SIL Open Font License 1.1 (`OFL-Lato.txt`); OS Mono is DejaVu Sans
  Mono under the Bitstream Vera licence (`LICENSE-DejaVu.txt`).

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `OSSans-Light.woff2` | 19808 | `f79e72058e6783380546ff12d66312ffc70e9396ace0fbd3b809a6c22e3eb1c1` |
| `OSSans-Regular.woff2` | 20008 | `db013f8b0fa0bd71e77291b596d6f15b87bde713938d5c1bb0b3f9d429d3bc4a` |
| `OSSans-Semibold.woff2` | 20044 | `01b6f6a44297e3962c68eab5fa48e1cffe243f8cafd923ebef8d208292647f98` |
| `OSSans-Bold.woff2` | 19892 | `c0358d44803456607bbdd95600c0c0a8bfa112caca892795ee4de96048ad1501` |
| `OSMono-Regular.woff2` | 8928 | `2ab6bd1455b8e4dbbea00b891c866a58ac1cd2cecdf7e5b737af7315e2922903` |
