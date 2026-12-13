import SwiftUI

/// S02 Settings: two RPC endpoints with latency and agreement check, server, network, explorer,
/// and biometric app lock. Built from stock inset grouped `List`.
public struct SettingsScreen: View {
    @ObservedObject private var store: SettingsStore
    private let openNotifications: (() -> Void)?

    @State private var editingSlot: EndpointSlot?
    @State private var editingServer = false
    @State private var pickingExplorer = false

    public init(
        store: SettingsStore = .shared, initialEditingSlot: EndpointSlot? = nil,
        openNotifications: (() -> Void)? = nil
    ) {
        self.store = store
        self.openNotifications = openNotifications
        _editingSlot = State(initialValue: initialEditingSlot)
    }

    private var testing: Bool {
        store.testRun == .testing
    }

    private var firstProbe: EndpointProbeOutcome? {
        if case .done(let first, _, _) = store.testRun { return first }
        return nil
    }

    private var secondProbe: EndpointProbeOutcome? {
        if case .done(_, let second, _) = store.testRun { return second }
        return nil
    }

    public var body: some View {
        List {
            endpointsSection
            networkSection
            deviceSection
        }
        .treasuryList()
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s02")
        .kitSheet(item: $editingSlot) { slot in
            EndpointEditSheet(
                slot: slot,
                initialURL: store.endpoint(for: slot) ?? "",
                otherURL: store.otherEndpoint(for: slot),
                transport: store.transport,
                onSave: { url in
                    store.saveEndpoint(url, for: slot)
                },
                onClose: { editingSlot = nil }
            )
        }
        .kitSheet(isPresented: $editingServer) {
            ServerEditSheet(
                initialURL: store.settings.serverUrl,
                onSave: { url in
                    store.saveServerUrl(url)
                },
                onClose: { editingServer = false }
            )
        }
        .kitSheet(isPresented: $pickingExplorer) {
            ExplorerPickerSheet(
                current: store.settings.explorer,
                onSelect: { option in
                    store.setExplorer(option)
                    pickingExplorer = false
                },
                onClose: { pickingExplorer = false }
            )
        }
    }

    private var endpointsSection: some View {
        Section {
            endpointRow(
                slot: .primary,
                url: store.settings.primaryEndpoint,
                probe: firstProbe
            )
            endpointRow(
                slot: .secondary,
                url: store.settings.secondaryEndpoint,
                probe: secondProbe
            )
            Button {
                Task { await store.testEndpoints() }
            } label: {
                HStack(spacing: 8) {
                    if testing {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: "antenna.radiowaves.left.and.right")
                    }
                    Text(testing ? "Testing" : "Test endpoints")
                        .font(.body.weight(.medium))
                }
                .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target, alignment: .leading)
                .contentShape(Rectangle())
            }
            .disabled(testing)
            .kitTestId("s02-rpc-test")
        } header: {
            Text("RPC endpoints")
        } footer: {
            endpointFooter
            Text("Your phone checks the same accounts with two independent providers before signing.")
        }
    }

    private func endpointRow(slot: EndpointSlot, url: String?, probe: EndpointProbeOutcome?) -> some View {
        Button {
            editingSlot = slot
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(slot.label)
                        .kitText(OSType.body)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    latencyView(probe: probe, slot: slot)
                    statusIcon(probe: probe)
                    Image(systemName: "chevron.forward")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .accessibilityHidden(true)
                }
                Text(url.map { SettingsProbe.shortHost($0, maxChars: 42) } ?? "None")
                    .kitText(OSType.mono, numeric: true)
                    .foregroundStyle(url == nil ? Color.secondary : Color.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(.vertical, 2)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .kitTestId("s02-rpc-\(slot.rawValue)")
    }

    private func latencyView(probe: EndpointProbeOutcome?, slot: EndpointSlot) -> some View {
        let text: String
        if testing {
            text = "Testing"
        } else if let ms = probe?.ms {
            text = "\(ms)\(KitNumber.nbsp)ms"
        } else {
            text = "—"
        }
        return Text(text)
            .kitText(OSType.monoSmall, numeric: true)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .frame(minWidth: 56, alignment: .trailing)
            .kitTestId("s02-rpc-\(slot.rawValue)-latency")
    }

    @ViewBuilder
    private func statusIcon(probe: EndpointProbeOutcome?) -> some View {
        if testing || probe == nil {
            Image(systemName: "circle")
                .font(.caption)
                .foregroundStyle(Color(.tertiaryLabel))
                .accessibilityLabel("Not tested")
        } else if probe?.isOk == true {
            Image(systemName: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(.green)
                .accessibilityLabel("Answering")
        } else {
            Image(systemName: "xmark.octagon.fill")
                .font(.caption)
                .foregroundStyle(.red)
                .accessibilityLabel("Did not answer")
        }
    }

    @ViewBuilder
    private var endpointFooter: some View {
        if store.isSameProvider {
            Label {
                Text("Both endpoints are the same provider. Use two providers.")
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange)
            }
            .font(.footnote)
            .foregroundStyle(.primary)
            .kitTestId("s02-rpc-result")
        } else if case .done(_, _, let verdict) = store.testRun {
            switch verdict {
            case .agree(let slot):
                Label {
                    Text("Test account matched. Latest slot \(SettingsProbe.slotText(slot)).")
                        .monospacedDigit()
                } icon: {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                }
                .font(.footnote)
                .foregroundStyle(.primary)
                .kitTestId("s02-rpc-result")
            case .down(let which):
                Label {
                    Text("\(which.label) did not answer.")
                } icon: {
                    Image(systemName: "xmark.octagon.fill")
                        .foregroundStyle(.red)
                }
                .font(.footnote)
                .foregroundStyle(.primary)
                .kitTestId("s02-rpc-result")
            case .disagree:
                Label {
                    Text("Endpoints disagree. Nothing to sign.")
                } icon: {
                    Image(systemName: "xmark.octagon.fill")
                        .foregroundStyle(.red)
                }
                .font(.footnote)
                .foregroundStyle(.primary)
                .kitTestId("s02-rpc-result")
            }
        }
    }

    private var networkSection: some View {
        Section("Network") {
            Button {
                editingServer = true
            } label: {
                LabeledContent("Valuation server") {
                    HStack(spacing: 6) {
                        Text(store.settings.serverUrl.isEmpty ? "None" : SettingsProbe.shortHost(store.settings.serverUrl, maxChars: 28))
                            .kitText(store.settings.serverUrl.isEmpty ? OSType.body : OSType.mono)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Image(systemName: "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .accessibilityHidden(true)
                    }
                }
                .frame(minHeight: TreasuryStyle.target)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .kitTestId("s02-server")

            LabeledContent("Network", value: store.settings.networkDisplayName)
                .kitTestId("s02-network")

            Button {
                pickingExplorer = true
            } label: {
                LabeledContent("Explorer") {
                    HStack(spacing: 6) {
                        Text(store.settings.explorer.displayName)
                            .kitText(OSType.body)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Image(systemName: "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .accessibilityHidden(true)
                    }
                }
                .frame(minHeight: TreasuryStyle.target)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .kitTestId("s02-explorer")
        }
    }

    private var deviceSection: some View {
        Section {
            if let openNotifications {
                Button(action: openNotifications) {
                    HStack {
                        Label("Notifications", systemImage: "bell")
                        Spacer()
                        Image(systemName: "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: TreasuryStyle.target)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Choose which squadron updates reach this device.")
                .kitTestId("s02-notifications")
            }
            Toggle(
                isOn: Binding(
                    get: { store.settings.appLockEnabled },
                    set: { next in Task { await store.setAppLock(next) } }
                )
            ) {
                Label("App lock", systemImage: store.biometrics.symbolName)
            }
            .tint(TreasuryStyle.solid)
            .disabled(store.changingAppLock)
            .kitTestId("s02-app-lock")
        } header: {
            Text("Device")
        } footer: {
            if store.appLockChangeFailed {
                Text("App lock didn’t change. Authenticate on this device to try again.")
            } else {
                Text("Require authentication when you open OpenSquadron or return to it.")
            }
        }
    }
}

/// Sheet for editing and probing one RPC endpoint before saving.
public struct EndpointEditSheet: View {
    let slot: EndpointSlot
    let otherURL: String?
    let transport: any SettingsProbeTransport
    let onSave: (String) -> Result<Void, SettingsEditError>
    let onClose: () -> Void

    @State private var urlText: String
    @State private var testing = false
    @State private var testedURL: String?
    @State private var outcome: EndpointProbeOutcome?
    @State private var validationError: SettingsEditError?

    public init(
        slot: EndpointSlot,
        initialURL: String,
        otherURL: String?,
        transport: any SettingsProbeTransport = URLSessionProbeTransport(),
        initialError: SettingsEditError? = nil,
        onSave: @escaping (String) -> Result<Void, SettingsEditError>,
        onClose: @escaping () -> Void
    ) {
        self.slot = slot
        self.otherURL = otherURL
        self.transport = transport
        self.onSave = onSave
        self.onClose = onClose
        _urlText = State(initialValue: initialURL)
        _validationError = State(initialValue: initialError)
    }

    private var normalizedURL: String? {
        SettingsProbe.normalizeEndpoint(urlText)
    }

    private var inlineInvalid: Bool {
        !urlText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && normalizedURL == nil
    }

    private var canSave: Bool {
        guard let normalized = normalizedURL,
              let testedURL,
              testedURL == normalized,
              outcome?.isOk == true
        else { return false }
        if let otherURL, SettingsProbe.sameProvider(normalized, otherURL) {
            return false
        }
        return true
    }

    private var errorMessage: String? {
        if inlineInvalid || validationError == .invalidHttpsUrl {
            return "That is not an https URL."
        }
        if validationError == .sameProvider {
            return "Both endpoints are the same provider. Use two providers."
        }
        if let normalized = normalizedURL, let otherURL, SettingsProbe.sameProvider(normalized, otherURL) {
            return "Both endpoints are the same provider. Use two providers."
        }
        return nil
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://", text: $urlText)
                        .kitText(OSType.mono)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: urlText) { _ in
                            testedURL = nil
                            outcome = nil
                            validationError = nil
                        }
                        .kitTestId("s02-edit-url")
                } header: {
                    Text("URL")
                } footer: {
                    VStack(alignment: .leading, spacing: 6) {
                        if let errorMessage {
                            Label {
                                Text(errorMessage)
                            } icon: {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(.red)
                            }
                            .foregroundStyle(.primary)
                            .kitTestId("s02-edit-error")
                        }
                        if let outcome {
                            switch outcome {
                            case .ok(let ms, _, _):
                                Label {
                                    Text("\(ms)\(KitNumber.nbsp)ms")
                                        .monospacedDigit()
                                } icon: {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(.green)
                                }
                                .foregroundStyle(.primary)
                                .kitTestId("s02-edit-result")
                            case .failed:
                                Label {
                                    Text("\(slot.label) did not answer.")
                                } icon: {
                                    Image(systemName: "xmark.octagon.fill")
                                        .foregroundStyle(.red)
                                }
                                .foregroundStyle(.primary)
                                .kitTestId("s02-edit-result")
                            }
                        }
                    }
                    .font(.footnote)
                }

                Section {
                    KitButton(testing ? "Testing" : "Test", tone: .secondary, wide: true, testId: "s02-edit-test") {
                        Task { await runProbe() }
                    }
                    .disabled(testing || normalizedURL == nil)
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(Color.clear)

                    KitButton("Save", tone: .primary, wide: true, testId: "s02-edit-save") {
                        save()
                    }
                    .disabled(!canSave)
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(Color.clear)
                }
            }
            .navigationTitle("Edit endpoint")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s02-edit")
    }

    private func runProbe() async {
        guard let normalized = normalizedURL else {
            validationError = .invalidHttpsUrl
            return
        }
        testing = true
        validationError = nil
        let result = await SettingsProbe.probe(endpoint: normalized, transport: transport)
        testing = false
        guard normalized == normalizedURL else { return }
        testedURL = normalized
        outcome = result
    }

    private func save() {
        guard let normalized = normalizedURL else {
            validationError = .invalidHttpsUrl
            return
        }
        switch onSave(normalized) {
        case .success:
            onClose()
        case .failure(let error):
            validationError = error
        }
    }
}

private struct ServerEditSheet: View {
    let onSave: (String) -> Result<Void, SettingsEditError>
    let onClose: () -> Void

    @State private var urlText: String
    @State private var invalid = false

    init(initialURL: String, onSave: @escaping (String) -> Result<Void, SettingsEditError>, onClose: @escaping () -> Void) {
        self.onSave = onSave
        self.onClose = onClose
        _urlText = State(initialValue: initialURL)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://", text: $urlText)
                        .kitText(OSType.mono)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: urlText) { _ in invalid = false }
                        .kitTestId("s02-server-url")
                } header: {
                    Text("URL")
                } footer: {
                    if invalid {
                        Label {
                            Text("That is not an https URL.")
                        } icon: {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.red)
                        }
                        .font(.footnote)
                        .foregroundStyle(.primary)
                        .kitTestId("s02-server-error")
                    } else {
                        Text("Optional. This server sees the multisig address and provides balances and prices. Signing uses only your two RPC endpoints.")
                    }
                }

                Section {
                    KitButton("Save", tone: .primary, wide: true, testId: "s02-server-save") {
                        if case .success = onSave(urlText) {
                            onClose()
                        } else {
                            invalid = true
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(Color.clear)
                }
            }
            .navigationTitle("Server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
        .kitTestId("s02-server-sheet")
    }
}

private struct ExplorerPickerSheet: View {
    let current: ExplorerOption
    let onSelect: (ExplorerOption) -> Void
    let onClose: () -> Void

    var body: some View {
        NavigationStack {
            List {
                ForEach(ExplorerOption.allCases) { option in
                    Button {
                        onSelect(option)
                    } label: {
                        HStack {
                            Text(option.displayName)
                                .kitText(OSType.body)
                                .foregroundStyle(.primary)
                            Spacer()
                            if option == current {
                                Image(systemName: "checkmark")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(Color.accentColor)
                            }
                        }
                        .frame(minHeight: TreasuryStyle.target)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .kitTestId("s02-explorer-\(option.rawValue)")
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Explorer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
        .kitTestId("s02-explorer-sheet")
    }
}
