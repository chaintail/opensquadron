import ChainCore
import SwiftUI
import UIKit

/// S01 Connect: connect Phantom or Solflare via the wallet protocol, or watch an address without
/// a key. Built from stock SwiftUI inset grouped lists and system sheets.
public struct ConnectScreen: View {
    private static let sourceURL = URL(string: "https://github.com/chaintail/opensquadron")!

    @ObservedObject private var identity: IdentityStore
    @ObservedObject private var settings: SettingsStore
    private let savedSquadrons: [SquadronRowModel]
    private let onManageSquadrons: (() -> Void)?
    private let onOpenSquadron: ((String) -> Void)?

    @State private var switchingWallet = false
    @State private var showingWatchSheet = false
    @Environment(\.scenePhase) private var scenePhase

    public init(
        identity: IdentityStore = .shared,
        settings: SettingsStore = .shared,
        savedSquadrons: [SquadronRowModel] = [],
        onOpenSquadron: ((String) -> Void)? = nil,
        onManageSquadrons: (() -> Void)? = nil
    ) {
        self.identity = identity
        self.settings = settings
        self.savedSquadrons = savedSquadrons
        self.onManageSquadrons = onManageSquadrons
        self.onOpenSquadron = onOpenSquadron
    }

    private var screenHeading: String {
        switch identity.mode {
        case .none: return "Connect a wallet"
        case .wallet: return "Connected"
        case .watch: return "Watching"
        }
    }

    public var body: some View {
        List {
            headerSection

            switch identity.mode {
            case .wallet(let wallet, let key):
                connectedSection(wallet: wallet, key: key)
                if switchingWallet {
                    walletsSection
                }
                savedSection
            case .watch(let key):
                watchingSection(key: key)
                walletsSection
                savedSection
            case .none:
                walletsSection
                watchEntrySection
            }

            footerSection
        }
        .treasuryList()
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                NavigationLink {
                    SettingsScreen(store: settings)
                } label: {
                    Image(systemName: "gearshape")
                }
                .accessibilityLabel("Settings")
                .accessibilityIdentifier("s01-settings")
            }
        }
        .onChange(of: identity.mode) { next in
            if case .wallet = next {
                switchingWallet = false
            }
        }
        .onChange(of: scenePhase) { next in
            if next == .active {
                identity.refreshWallets()
            }
        }
        .onOpenURL { url in
            if WalletDeeplinkProtocol.isWalletRedirectURL(url) {
                _ = identity.handleWalletRedirect(url)
            }
        }
        .kitSheet(isPresented: $showingWatchSheet) {
            WatchAddressSheet(
                onWatch: { address in
                    identity.watch(address)
                },
                onClose: { showingWatchSheet = false }
            )
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s01")
    }

    private var headerSection: some View {
        Section {
            VStack(spacing: 10) {
                Text(screenHeading)
                    .kitText(OSType.title)
                    .foregroundStyle(.primary)
                    .accessibilityAddTraits(.isHeader)
                if identity.mode == .none {
                    Text("Use your Solana wallet to vote and sign. Your keys stay in your wallet.")
                        .kitText(OSType.body)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 4, trailing: 16))
        }
    }

    private func connectedSection(wallet: WalletApp, key: String) -> some View {
        Section {
            LabeledContent {
                KeyText(key, testId: "s01-key")
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Your key")
                        .kitText(OSType.label)
                        .foregroundStyle(.primary)
                    Text(wallet.displayName)
                        .kitText(OSType.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Button {
                switchingWallet.toggle()
            } label: {
                Text("Switch wallet")
                    .kitText(OSType.body)
                    .foregroundStyle(TreasuryStyle.accent)
                    .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .kitTestId("s01-switch")

            Button(role: .destructive) {
                Task { await identity.disconnect() }
            } label: {
                Text("Disconnect")
                    .kitText(OSType.body)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .kitTestId("s01-disconnect")
        }
    }

    private func watchingSection(key: String) -> some View {
        Section {
            LabeledContent("Watch only") {
                KeyText(key, testId: "s01-key")
            }
            Button {
                identity.stopWatching()
            } label: {
                Text("Stop watching")
                    .kitText(OSType.body)
                    .foregroundStyle(TreasuryStyle.accent)
                    .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .kitTestId("s01-stop-watching")
        }
    }

    private var walletsSection: some View {
        Section("Wallets") {
            ForEach(identity.wallets) { descriptor in
                walletRow(descriptor)
            }
        }
    }

    @ViewBuilder
    private func walletRow(_ descriptor: WalletDescriptor) -> some View {
        let app = descriptor.app
        let isWaiting = identity.connectingWallet == app
        let anotherWaiting = identity.connectingWallet != nil && !isWaiting
        let refused = identity.refusedWallet == app

        VStack(alignment: .leading, spacing: 10) {
            if descriptor.installed {
                Button {
                    guard !isWaiting else { return }
                    Task { await identity.connect(app) }
                } label: {
                    walletRowContent(app: app, installed: true, waiting: isWaiting)
                }
                .buttonStyle(.plain)
                .disabled(anotherWaiting)
                .kitTestId("s01-wallet-\(app.slug)")
            } else {
                Link(destination: app.appStoreURL) {
                    walletRowContent(app: app, installed: false, waiting: false)
                }
                .buttonStyle(.plain)
                .disabled(anotherWaiting)
                .kitTestId("s01-wallet-\(app.slug)")
            }

            if isWaiting {
                KitButton("Cancel", tone: .secondary, small: true) {
                    identity.cancelConnect()
                }
                .padding(.top, 2)
                .kitTestId("s01-cancel-connect")
            }

            if refused {
                VStack(alignment: .leading, spacing: 8) {
                    Label {
                        Text("\(app.displayName) did not connect.")
                            .kitText(OSType.caption)
                    } icon: {
                        Image(systemName: "xmark.octagon.fill")
                            .foregroundStyle(.red)
                    }
                    .foregroundStyle(.primary)

                    KitButton("Try again", tone: .secondary, small: true) {
                        Task { await identity.connect(app) }
                    }
                }
                .padding(.top, 2)
                .kitTestId("s01-refused")
            }
        }
        .opacity(anotherWaiting ? 0.4 : 1)
    }

    private func walletRowContent(app: WalletApp, installed: Bool, waiting: Bool) -> some View {
        HStack(spacing: 12) {
            Image(systemName: app.symbolName)
                .font(.body.weight(.semibold))
                .foregroundStyle(Color(.label))
                .frame(width: 32, height: 32)
                .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius, style: .continuous))
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                Text(app.displayName)
                    .kitText(OSType.label)
                    .foregroundStyle(Color(.label))
                    .lineLimit(1)
                if waiting {
                    Text("Waiting for \(app.displayName)")
                        .kitText(OSType.caption)
                        .foregroundStyle(Color(.secondaryLabel))
                        .lineLimit(1)
                } else if installed {
                    Text("Installed")
                        .kitText(OSType.caption)
                        .foregroundStyle(Color(.secondaryLabel))
                        .lineLimit(1)
                } else {
                    Text("App Store")
                        .kitText(OSType.caption)
                        .foregroundStyle(Color(.secondaryLabel))
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            if waiting {
                ProgressView()
                    .controlSize(.small)
            } else if installed {
                Text("Connect")
                    .kitText(OSType.buttonSmall)
                    .foregroundStyle(TreasuryStyle.accent)
                    .lineLimit(1)
            } else {
                Text("Get")
                    .kitText(OSType.buttonSmall)
                    .foregroundStyle(TreasuryStyle.accent)
                    .lineLimit(1)
            }
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    private var watchEntrySection: some View {
        Section {
            Button {
                showingWatchSheet = true
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "eye")
                        .font(.body.weight(.medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 32, height: 32)
                        .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius, style: .continuous))
                        .accessibilityHidden(true)

                    Text("Watch an address")
                        .kitText(OSType.label)
                        .foregroundStyle(.primary)
                        .lineLimit(1)

                    Spacer(minLength: 8)

                    Image(systemName: "chevron.forward")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(identity.connectingWallet != nil)
            .kitTestId("s01-watch")
        }
    }

    private var savedSection: some View {
        Section("Saved on this device") {
            ForEach(savedSquadrons) { item in
                Button {
                    onOpenSquadron?(item.multisig)
                } label: {
                    HStack(spacing: TreasuryStyle.gap) {
                        VStack(alignment: .leading) {
                            Text(item.displayName)
                                .font(.headline)
                            Text(item.isUnnamed ? item.thresholdText : KitTime.shortKey(item.multisig))
                                .font(.footnote.monospacedDigit())
                                .foregroundStyle(TreasuryStyle.muted)
                        }
                        Spacer()
                        Image(systemName: "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(TreasuryStyle.muted)
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: TreasuryStyle.target)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .kitTestId("s01-squadron-\(item.multisig)")
            }
            if let onManageSquadrons {
                Button(action: onManageSquadrons) {
                    Label("Open a squadron", systemImage: "plus")
                        .frame(minHeight: TreasuryStyle.target)
                }
                .kitTestId("s01-open")
            }
        }
    }

    private var footerSection: some View {
        Section {
            HStack(spacing: 12) {
                Text("Open source. AGPL-3.0.")
                    .kitText(OSType.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Link("Source", destination: Self.sourceURL)
                    .kitText(OSType.caption)
                    .frame(minHeight: TreasuryStyle.target)
            }
            .frame(maxWidth: .infinity, alignment: .center)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
        }
    }
}

/// Sheet to open a squadron or wallet address in watch-only mode.
public struct WatchAddressSheet: View {
    let onWatch: (String) -> Bool
    let onClose: () -> Void

    @State private var input: String
    @State private var invalid: Bool
    @State private var scanning = false

    public init(
        initialInput: String = "",
        initialInvalid: Bool = false,
        onWatch: @escaping (String) -> Bool,
        onClose: @escaping () -> Void
    ) {
        self.onWatch = onWatch
        self.onClose = onClose
        _input = State(initialValue: initialInput)
        _invalid = State(initialValue: initialInvalid)
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 8) {
                        TextField("Paste an address or scan a QR code", text: $input)
                            .kitText(OSType.mono)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .onChange(of: input) { _ in invalid = false }
                            .kitTestId("s01-watch-input")
                        PasteButton(payloadType: String.self) { strings in
                            if let pasted = strings.first { input = pasted }
                        }
                        .tint(TreasuryStyle.solid)
                        .frame(minHeight: TreasuryStyle.target)
                    }
                } header: {
                    Text("Address")
                } footer: {
                    if invalid {
                        Label {
                            Text("That is not a Solana address.")
                        } icon: {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.red)
                        }
                        .font(.footnote)
                        .foregroundStyle(.primary)
                        .kitTestId("s01-watch-error")
                    }
                }

                Section {
                    KitButton("Scan QR", tone: .secondary, wide: true, testId: "s01-watch-scan") {
                        scanning = true
                    }
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(Color.clear)

                    KitButton("Open", tone: .primary, wide: true, testId: "s01-watch-open") {
                        submit(input)
                    }
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(Color.clear)
                }
            }
            .navigationTitle("Watch an address")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
            .sheet(isPresented: $scanning) {
                QRScannerSheet(
                    title: "Scan QR",
                    onCode: { code in
                        scanning = false
                        input = code
                    },
                    onClose: { scanning = false }
                )
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s01-watch-sheet")
    }

    private func submit(_ text: String) {
        if onWatch(text) {
            onClose()
        } else {
            invalid = true
        }
    }
}
