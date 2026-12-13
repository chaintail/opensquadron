# OpenSquadron listing images

Only the icon is a ready-made raster in this folder. It is the [brand icon](../../../../packages/ui-tokens/brand/app-icon-512.png) byte for byte. The banner template uses the night mark and wordmark from that same folder. Run from the repository root with Node 24 and `rsvg-convert` installed. Use a new, private directory whose parent already exists outside the checkout.

```sh
node apps/android/dappstore/assets/render.mjs "$PRIVATE/banner-review"
```

Review `banner.png` at actual size and in the portal preview before approving it. Check the arc edges and the legibility of the mark and wordmark, including where the store overlays the app icon. Verify the 512 × 512 opaque icon remains recognizable at small sizes. A generated file alone conveys no visual approval.

## Capture plan for the frozen Android release

Install the approved **signed** release on a compatible arm64 phone. Match the installed package, version, signer and APK checksum with the freeze. Use an authorized demonstration multisig with public-safe, accurate data and no private labels. Keep other apps, notifications, identifying information and wallet prompts out of frame. Do not stage a signature or submit a transaction for a screenshot.

| File | View to show | Before accepting |
| --- | --- | --- |
| `01.png` | Open multisig overview | The account, threshold and vault balance are legible. |
| `02.png` | Proposal list | A real pending proposal is visible with its status and title. |
| `03.png` | Payment review | Asset, recipient, total and proposal status agree with the actual proposal. |
| `04.png` | New payment before wallet handoff | The selected vault, distinct recipients and combined amount are clear. Leave without signing. |
| `05.png`–`08.png` | Optional additional views such as assets and activity | Each adds something different. Match the approved release and use consecutive names. |

Use original device imagery. Do not pass off a test renderer, debug rehearsal, prototype or simulated balance as a store screenshot. If a view would expose data that cannot be shared, use a different authorized example or leave the packet incomplete. Inspect each file for metadata and readable identifiers. Keep the device serial number, account information and private evidence out of the review packet.

The [store rules](https://docs.solanamobile.com/dapp-store/listing-page-guidelines) allow more formats than this kit. Here, prepare four to eight static PNGs of at most 3,000,000 bytes each, all exactly 9:16 or 16:9 and the same pixel dimensions. Aim for 1080 × 1920 or 1920 × 1080. Use a matching capture viewport or an honestly framed, approved presentation of the entire screen when a phone has a different ratio. Avoid stretching, cutting off important context or changing the interface.

Keep files outside the checkout. Record the device model, capture time, reviewed screenshot digests in order and approved APK digest in the private copy of [the publisher form](publisher.example.json). Get a fresh review if the APK or any image changes. The [offline checker](../submission/README.md) can verify files and declarations. Only a human comparing the images to the device can verify their origin.
