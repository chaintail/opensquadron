# OpenSquadron for Android

Kotlin and Compose approver app, Seeker first. Built with Gradle in CI.

- `app/`: the Compose app (shell, `ui/kit`, `wallet`, `auth`, `data`, `feature/<screen>`, `panel/<panel>`, `push`). Screens and panels register by folder; a Gradle task generates the registry.
- `chaincore/`: plain Kotlin JVM build (rpc, accounts, tx, decode, model), included by the app as a composite build. Its vector tests run without the Android toolchain.
