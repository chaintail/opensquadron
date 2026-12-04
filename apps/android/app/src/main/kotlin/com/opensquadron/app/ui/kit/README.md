# Android kit (`com.opensquadron.app.ui.kit`)

Stock Material 3 Compose components for the Android app. The public API stays stable across
buttons, hold-to-confirm, sheets, tags, bars, money/keys, explain popovers and icons, while every
surface renders with standard Material 3 typography (system font), shapes, ripple, motion and
colour roles (`MaterialTheme.colorScheme` plus `OsTheme.semantic` for positive and warning).

- Amounts use tabular figures (`tnum`); keys and hashes use `FontFamily.Monospace`.
- Every interactive control keeps a minimum 48 × 48 dp touch target.
- Signatures only start through `HoldToConfirm` (frame-clock hold duration, early release cancels,
  haptic confirmation, accessibility long-click action).
- Spacing uses `OsSpacing` (4, 8, 12, 16, 24 dp).
