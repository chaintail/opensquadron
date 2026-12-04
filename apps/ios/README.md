# OpenSquadron for iOS

SwiftUI approver app, generated with xcodegen from `project.yml`. Signing goes through wallet deeplinks.

- `App/`: `Shell`, `Kit`, `Wallet`, `Features/<Screen>`, `Push`. Screens register by folder; a pre-build script generates the registry.
- `ChainCore/`: Swift package with the chain codecs, pinned by the shared golden vectors.
- `ci/`: build and test scripts run on the macOS host.
