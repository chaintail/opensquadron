# Fonts

Both families ship inside the apps; nothing is fetched at run time.

| Family | Version | Copyright | Licence | Axes |
| --- | --- | --- | --- | --- |
| Archivo | 2.001 | Copyright 2020 The Archivo Project Authors (https://github.com/Omnibus-Type/Archivo) | SIL Open Font License 1.1, no Reserved Font Name (`OFL-Archivo.txt`) | wght 100 to 900, wdth 62 to 125 |
| Martian Mono | 1.000 | Copyright 2021 The Martian Mono Project Authors (https://github.com/evilmartians/mono) | SIL Open Font License 1.1, no Reserved Font Name (`OFL-MartianMono.txt`) | wght 100 to 800, wdth 75 to 112.5 |

- `*.woff2` are the variable subsets of the chosen design direction, unchanged. They cover Basic Latin,
  Latin-1, en and em dashes, curly quotes, bullet, ellipsis, up and down arrows and U+2212 minus.
- `*.ttf` are the same fonts for Android (`res/font`) and iOS (`UIAppFonts`): decompressed with
  fontTools, with the name table set to the plain family (`Archivo` / `Archivo-Regular`,
  `Martian Mono` / `MartianMono-Regular`) and the OFL licence records added. Under the OFL these are
  Modified Versions; neither family has a Reserved Font Name, so the names stay.

| File | SHA-256 |
| --- | --- |
| `Archivo.woff2` | `129269d35067fc6c758964cf6fa3ab971c0d56526060cf04937a08cacd442b37` |
| `MartianMono.woff2` | `8e487a2e86cbc69c5fb0be8628fa8c5b6d0681c20a5bcc3df3d75adf6fe3401c` |
| `Archivo.ttf` | `7f501b25fbd9be7151eb1aff187d80e06007a8155d5a40e7244037f89a8cf2a4` |
| `MartianMono.ttf` | `75a7a85f27364ee1c7418733fb145477120a1d9da4c9646004ef9881f10457d0` |
