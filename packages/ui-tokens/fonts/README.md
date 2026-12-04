# Fonts

All three families ship inside the apps; nothing is fetched at run time. Each was checked against the
licence recorded with it on the build machine (`/usr/share/doc/fonts-lato/copyright`,
`/usr/share/doc/fonts-dejavu-mono/copyright`, the font name tables).

| Family as shipped | Source | Copyright | Licence | Files |
| --- | --- | --- | --- | --- |
| OS Sans | Lato 2.015 (Debian `fonts-lato`) | Copyright (c) 2011-2015 by tyPoland Lukasz Dziedzic, with Reserved Font Name "Lato" | SIL Open Font License 1.1 (`OFL-Lato.txt`) | `OSSans-Light` 300, `-Regular` 400, `-Semibold` 600, `-Bold` 700, `-Black` 900 |
| OS Mono | DejaVu Sans Mono 2.37 (Debian `fonts-dejavu-mono`) | Copyright (c) 2003 by Bitstream, Inc.; DejaVu changes are in the public domain | Bitstream Vera licence (`LICENSE-DejaVu.txt`) | `OSMono-Regular` 400, `-Bold` 700 |
| Archivo | Archivo 2.001, unchanged from the earlier direction | Copyright 2020 The Archivo Project Authors | SIL Open Font License 1.1, no Reserved Font Name (`OFL-Archivo.txt`) | `Archivo` variable, wght 100 to 900, wdth 62 to 125 |

- OS Sans and OS Mono are the Onyx look's Lato and its mono. Both are subsets, which the licences
  count as modified fonts: Lato's licence reserves the name "Lato" for unmodified copies, and the
  Bitstream Vera licence bars "Bitstream" and "Vera" from a modified font's names. So the subsets carry
  new names (OS Mono is the name the Onyx entry itself gave its mono). Copyright, trademark and licence
  records in the name table are kept as they were.
- Archivo sets only the word mark, Topaz's lettering ("OPEN" at 340, "SQUADRON" at 800, width 125%);
  `brand/wordmark.svg` is the same lettering outlined.
- Coverage: Basic Latin, Latin-1, Latin Extended-A, dashes, curly quotes, bullet, ellipsis, per mille,
  prime, euro, trade mark, arrows, the minus sign U+2212, multiplication and comparison signs and thin
  and narrow no-break spaces. OpenType layout features are kept (kerning, ligatures, figure styles).
- `*.woff2` serve the web, `*.ttf` the phones (Android `res/font`, iOS `UIAppFonts`).
- Built with fontTools 4.57: subset to the coverage above, name records 1 to 6, 16 and 17 rewritten,
  then saved as TTF and WOFF2.

| File | SHA-256 |
| --- | --- |
| `OSSans-Light.woff2` | `ac81388fd125e1daf9e79e0cb324db6100f2afb384056a0532d52970024afb55` |
| `OSSans-Light.ttf` | `c9ad22f771959f4df3fcf2d563fc8c29e69a530ec5e529f354923845d2943daf` |
| `OSSans-Regular.woff2` | `b1797e6fb69ef0176201a20feffa9f8fb17d8535b36d99f9c0716f5e337cd60d` |
| `OSSans-Regular.ttf` | `179dd4cacae0c5cab94415e522c36c2b75c7ecd3f906a5332e03440cdbab09ef` |
| `OSSans-Semibold.woff2` | `c88b7608926fa057dfec512c0cae5e16eea07b9d8edb1a351f485e856d352f5c` |
| `OSSans-Semibold.ttf` | `4b2ebcf3f236a2f581e671ebd8966585e29756b22c08c310cf35862cce310a3d` |
| `OSSans-Bold.woff2` | `51df22901cf823ba9a08db3da221a179a291c683b738b54adf53a6e46cbcd29e` |
| `OSSans-Bold.ttf` | `1653589f9a098f21c56eda7fbaa4fd1270a1e1d2071536457ee9e030963ede6b` |
| `OSSans-Black.woff2` | `bb0ee9c7a865d7aee53f51d200d5874f73e28ab431223383d1cfebae63486b78` |
| `OSSans-Black.ttf` | `a9ec7d2b7040ebc7060df378c8c12ef15be924ce3ccb94ba765feb42e9accfc3` |
| `OSMono-Regular.woff2` | `471e42a242db85776f1f87a2e1f424d717566d8fd50f42f9569d473b88cdc855` |
| `OSMono-Regular.ttf` | `8e0697de719bee5e650578b230e0a8395a66f2cc8f692f91108af3d6da627449` |
| `OSMono-Bold.woff2` | `cfbec3cee7af909e7a9c1b4dc5b24eee43c144f09b460538f519a824ea27d3db` |
| `OSMono-Bold.ttf` | `91d99b1460769417a164adc13b8002f64cad2370e025f0d47cb1e047fd8a7ab5` |
| `Archivo.woff2` | `129269d35067fc6c758964cf6fa3ab971c0d56526060cf04937a08cacd442b37` |
| `Archivo.ttf` | `7f501b25fbd9be7151eb1aff187d80e06007a8155d5a40e7244037f89a8cf2a4` |
