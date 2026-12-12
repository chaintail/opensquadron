import ChainCore
import SwiftUI
import UIKit

/// S03 Squadrons: roster of squadrons, active switcher, rename/archive/QR actions, and add flow
/// (address, QR scan or link). Presented as a system sheet from the navigation bar.
public struct SquadronsScreen: View {
    @ObservedObject private var store: SquadronsStore
    private let onSelectSquadron: (String) -> Void
    private let onClose: () -> Void

    @State private var showingAdd = false
    @State private var archivedExpanded: Bool
    @State private var renamingRow: SquadronRowModel?
    @State private var qrRow: SquadronRowModel?
    @State private var copiedAddress: String?

    public init(
        store: SquadronsStore = .shared,
        identity: IdentityStore = .shared,
        initialArchivedExpanded: Bool = false,
        onSelectSquadron: @escaping (String) -> Void = { _ in },
        onClose: @escaping () -> Void = {}
    ) {
        self.store = store
        self.onSelectSquadron = onSelectSquadron
        self.onClose = onClose
        _archivedExpanded = State(initialValue: initialArchivedExpanded)
    }

    private var active: [SquadronRowModel] { store.activeRows }
    private var archived: [SquadronRowModel] { store.archivedRows }
    private var isLoading: Bool { store.loadState == .loading && active.isEmpty && archived.isEmpty }
    private var isFailed: Bool { store.loadState == .failed && active.isEmpty && archived.isEmpty }
    private var isEmpty: Bool { !isLoading && !isFailed && active.isEmpty && archived.isEmpty }

    public var body: some View {
        NavigationStack {
            List {
                if store.loadState == .stale {
                    staleBannerRow
                }

                if isLoading {
                    loadingSection
                } else if isFailed {
                    failedSection
                } else if isEmpty {
                    emptySection
                } else {
                    if !active.isEmpty {
                        Section {
                            ForEach(active) { row in
                                squadronRow(row, isArchived: false)
                            }
                        }
                        .kitTestId("s03-list")
                    }

                    if !archived.isEmpty {
                        Section {
                            DisclosureGroup(isExpanded: $archivedExpanded) {
                                ForEach(archived) { row in
                                    squadronRow(row, isArchived: true)
                                }
                            } label: {
                                HStack(spacing: 8) {
                                    Text("Archived")
                                        .kitText(OSType.label)
                                        .foregroundStyle(.primary)
                                    Text("\(archived.count)")
                                        .kitText(OSType.monoSmall, numeric: true)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .kitTestId("s03-archived-toggle")
                        }
                        .kitTestId("s03-archived")
                    }
                }
            }
            .treasuryList()
            .navigationTitle("Squadrons")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
            .safeAreaInset(edge: .bottom) {
                if !isEmpty && !isLoading {
                    VStack(spacing: 0) {
                        Divider()
                        KitButton("Add squadron", tone: .primary, wide: true, testId: "s03-add") {
                            showingAdd = true
                        }
                        .tint(TreasuryStyle.solid)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                    }
                    .background(.bar)
                }
            }
            .navigationDestination(isPresented: $showingAdd) {
                AddSquadronView(
                    store: store,
                    onAdded: { multisig in
                        showingAdd = false
                        store.openSquadron(multisig)
                        onSelectSquadron(multisig)
                        onClose()
                    }
                )
            }
            .kitSheet(item: $renamingRow) { row in
                RenameSquadronSheet(
                    initialName: row.name ?? "",
                    onSave: { name in
                        store.renameSquadron(row.multisig, to: name)
                        renamingRow = nil
                    },
                    onClose: { renamingRow = nil }
                )
            }
            .kitSheet(item: $qrRow) { row in
                SquadronQRSheet(
                    name: row.displayName,
                    link: SquadronBook.link(webHost: store.webHost, multisig: row.multisig),
                    onClose: { qrRow = nil }
                )
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s03")
    }

    private var staleBannerRow: some View {
        Section {
            HStack(spacing: 10) {
                KitTag(.stale)
                Text("Squadrons did not refresh.")
                    .kitText(OSType.bodySmall)
                    .foregroundStyle(.primary)
                Spacer(minLength: 8)
                Button("Try again") {
                    Task { await store.refresh() }
                }
                .font(.subheadline.weight(.medium))
            }
            .frame(minHeight: 44)
            .kitTestId("s03-stale")
        }
    }

    private var loadingSection: some View {
        Section {
            ProgressView("Loading saved squadrons…")
                .padding(.vertical, TreasuryStyle.gap)
        }
        .kitTestId("s03-loading")
    }

    private var failedSection: some View {
        Section {
            VStack(spacing: 12) {
                Image(systemName: "xmark.octagon.fill")
                    .font(.title2)
                    .foregroundStyle(.red)
                    .accessibilityHidden(true)
                Text("Squadrons did not load.")
                    .kitText(OSType.heading)
                    .foregroundStyle(.primary)
                Text("Check your connection, then try again.")
                    .kitText(OSType.body)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                KitButton("Try again", tone: .secondary, small: true) {
                    Task { await store.refresh() }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
            .kitTestId("s03-error")
        }
    }

    private var emptySection: some View {
        Section {
            VStack(spacing: 12) {
                Image(systemName: "person.3")
                    .font(.title2)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text("No squadrons yet")
                    .kitText(OSType.heading)
                    .foregroundStyle(.primary)
                Text("Add one by address, QR code or link.")
                    .kitText(OSType.body)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                KitButton("Add squadron", tone: .primary, testId: "s03-add") {
                    showingAdd = true
                }
                .tint(TreasuryStyle.solid)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 24)
            .kitTestId("s03-empty")
        }
    }

    private func squadronRow(_ row: SquadronRowModel, isArchived: Bool) -> some View {
        let isCurrent = store.currentMultisig == row.multisig
        return HStack(alignment: .center, spacing: 10) {
            Button {
                if isArchived { store.restoreSquadron(row.multisig) }
                store.openSquadron(row.multisig)
                onSelectSquadron(row.multisig)
                onClose()
            } label: {
                HStack(alignment: .center, spacing: 12) {
                    Text(SquadronBook.initials(name: row.name, multisig: row.multisig))
                        .kitText(OSType.monoSmall)
                        .foregroundStyle(Color(.label))
                        .frame(width: 36, height: 36)
                        .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius, style: .continuous))
                        .accessibilityHidden(true)

                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 8) {
                            Text(row.displayName)
                                .kitText(row.isUnnamed ? OSType.mono : OSType.label)
                                .foregroundStyle(Color(.label))
                                .lineLimit(1)
                                .layoutPriority(1)
                                .kitTestId("s03-row-\(row.multisig)-name")
                            Spacer(minLength: 4)
                            if store.listedItems.contains(where: { $0.multisig.value == row.multisig }) {
                                Image(systemName: row.health.symbolName)
                                    .font(.caption)
                                    .foregroundStyle(row.health.color)
                                    .accessibilityLabel(row.health.accessibleLabel)
                                    .kitTestId("s03-row-\(row.multisig)-health")
                            }
                        }

                        KitFlow(spacing: 8, rowSpacing: 4) {
                            if !row.isUnnamed {
                                Text(KitTime.shortKey(row.multisig)).kitText(OSType.monoSmall)
                            }
                            Text(row.thresholdText)
                                .kitText(OSType.caption, numeric: true)
                                .foregroundStyle(Color(.secondaryLabel))
                                .lineLimit(1)
                                .fixedSize()
                            if let navUsd = row.navUsd, let formatted = try? KitNumber.usd(navUsd, .halfEven) {
                                Text(formatted)
                                    .kitText(OSType.caption, numeric: true)
                                    .foregroundStyle(Color(.secondaryLabel))
                                    .lineLimit(1)
                                    .fixedSize()
                            }
                            if isCurrent {
                                ToneTag("Current", tone: .ink, showGlyph: false, testId: "s03-row-\(row.multisig)-current")
                            }
                            if row.pendingCount > 0 {
                                Text("\(row.pendingCount)\(KitNumber.nbsp)pending")
                                    .kitText(OSType.badge, numeric: true)
                                    .foregroundStyle(Color.accentColor)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Color.accentColor.opacity(0.14), in: Capsule())
                                    .lineLimit(1)
                                    .fixedSize()
                                    .kitTestId("s03-row-\(row.multisig)-pending")
                            }
                        }
                    }
                }
                .frame(minHeight: 54)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(isArchived ? "Restore and open this squadron." : "Open this squadron.")

            Menu {
                rowActions(for: row, isArchived: isArchived)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.body)
                    .foregroundStyle(Color(.secondaryLabel))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("More for \(row.displayName)")
            .kitTestId("s03-row-\(row.multisig)-more")
        }
        .contextMenu {
            rowActions(for: row, isArchived: isArchived)
        }
        .kitTestId("s03-row-\(row.multisig)")
    }

    @ViewBuilder
    private func rowActions(for row: SquadronRowModel, isArchived: Bool) -> some View {
        Button {
            renamingRow = row
        } label: {
            Label("Rename", systemImage: "pencil")
        }
        if isArchived {
            Button {
                store.restoreSquadron(row.multisig)
            } label: {
                Label("Restore", systemImage: "arrow.uturn.backward")
            }
        } else {
            Button {
                store.archiveSquadron(row.multisig)
            } label: {
                Label("Archive", systemImage: "archivebox")
            }
        }
        Button {
            UIPasteboard.general.string = row.multisig
            copiedAddress = row.multisig
        } label: {
            Label(copiedAddress == row.multisig ? "Copied" : "Copy address", systemImage: "doc.on.doc")
        }
        Button {
            qrRow = row
        } label: {
            Label("Show QR", systemImage: "qrcode")
        }
    }
}

/// A pasted address, web link and QR code all enter the same local verification flow.
public struct AddSquadronView: View {
    public enum PreviewLoadState: Equatable {
        case idle
        case loading
        case loaded(SquadronPreview)
        case invalid
        case mismatch
        case unavailable
    }

    @ObservedObject private var store: SquadronsStore
    private let onAdded: (String) -> Void
    @State private var inputText: String
    @State private var previewState: PreviewLoadState
    @State private var showingScanner = false
    @State private var verificationID: UUID?

    public init(
        store: SquadronsStore = .shared,
        initialInput: String = "",
        initialPreviewState: PreviewLoadState = .idle,
        onAdded: @escaping (String) -> Void = { _ in }
    ) {
        self.store = store
        self.onAdded = onAdded
        _inputText = State(initialValue: initialInput)
        _previewState = State(initialValue: initialPreviewState)
    }

    private var key: String? {
        SquadronBook.parseInput(inputText, webHost: store.webHost)
    }

    public var body: some View {
        List {
            Section {
                TextField("Multisig address or link", text: $inputText, axis: .vertical)
                    .font(.body.monospaced())
                    .lineLimit(1...5)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    .frame(minHeight: TreasuryStyle.target)
                    .onChange(of: inputText) { _ in
                        previewState = .idle
                        verificationID = UUID()
                    }
                    .kitTestId("s03-input")
                KitFlow(spacing: TreasuryStyle.inset, rowSpacing: TreasuryStyle.gap) {
                    PasteButton(payloadType: String.self) { values in
                        if let value = values.first { inputText = value }
                    }
                    .tint(TreasuryStyle.solid)
                    .frame(minHeight: TreasuryStyle.target)
                    .kitTestId("s03-add-paste")
                    Button { showingScanner = true } label: {
                        Label("Scan QR", systemImage: "qrcode.viewfinder")
                            .frame(minHeight: TreasuryStyle.target)
                    }
                    .buttonStyle(.borderless)
                    .kitTestId("s03-add-scan")
                }
            } footer: {
                Text("Use the Squads multisig address. You can open it without signing.")
            }
            .listRowBackground(TreasuryStyle.raised)
            previewSection
        }
        .treasuryList()
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Open a squadron")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: verificationID) {
            guard let id = verificationID else { return }
            await verify(id)
        }
        .sheet(isPresented: $showingScanner) {
            QRScannerSheet(
                title: "Scan QR",
                onCode: { value in
                    showingScanner = false
                    inputText = value
                },
                onClose: { showingScanner = false }
            )
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s03-add-sheet")
    }

    @ViewBuilder
    private var previewSection: some View {
        switch previewState {
        case .idle:
            EmptyView()
        case .loading:
            Section {
                ProgressView("Checking both RPC endpoints…")
                    .kitTestId("s03-preview-loading")
            }
        case .invalid:
            Section {
                Label("Enter a valid multisig address or OpenSquadron link.", systemImage: "exclamationmark.circle")
                    .kitTestId("s03-invalid")
            }
        case .mismatch, .unavailable:
            Section {
                Label(
                    previewState == .mismatch
                        ? "The endpoints disagree. Verification stopped."
                        : "Couldn’t verify this address. Check the address and both endpoints in Settings.",
                    systemImage: "exclamationmark.triangle.fill"
                )
                .kitTestId("s03-verification-error")
                Button("Try again") { verificationID = UUID() }
                    .frame(minHeight: TreasuryStyle.target)
            }
        case .loaded(let preview):
            if preview.multisig == key {
                verifiedSection(preview)
            }
        }
    }

    private func verifiedSection(_ preview: SquadronPreview) -> some View {
        let archived = store.book.archived.contains(preview.multisig)
        return Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                Label("Both endpoints agree", systemImage: "checkmark.shield.fill")
                    .font(.headline)
                    .foregroundStyle(TreasuryStyle.accent)
                if let name = store.name(for: preview.multisig) ?? preview.name {
                    Text(name).font(.headline)
                }
                Text(preview.multisig)
                    .font(.subheadline.monospaced())
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .kitTestId("s03-preview-address")
                Text("\(preview.threshold) of \(preview.memberCount) voters required")
                    .font(.subheadline.monospacedDigit())
                Button {
                    guard key == preview.multisig else { return }
                    store.addSquadron(preview.multisig, preview: preview)
                    onAdded(preview.multisig)
                } label: {
                    Text(archived ? "Restore and open" : "Open squadron")
                        .font(.headline)
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                }
                .buttonStyle(.borderedProminent)
                .tint(TreasuryStyle.solid)
                .kitTestId("s03-preview-add")
            }
            .padding(.vertical, TreasuryStyle.gap)
            .kitTestId("s03-preview")
        } footer: {
            Text("Compare the full address with the one your team shared.")
        }
        .listRowBackground(TreasuryStyle.raised)
    }

    @MainActor
    private func verify(_ id: UUID) async {
        guard !inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        do {
            try await Task.sleep(nanoseconds: 300_000_000)
            guard id == verificationID else { return }
            guard let address = key else {
                previewState = .invalid
                return
            }
            previewState = .loading
            let result = try await store.verifyPreview(multisig: address)
            guard id == verificationID, key == address, !Task.isCancelled else { return }
            previewState = result.multisig == address ? .loaded(result) : .invalid
        } catch {
            guard id == verificationID, !Task.isCancelled else { return }
            previewState = error is VerificationMismatchError ? .mismatch : .unavailable
        }
    }
}

private struct RenameSquadronSheet: View {
    let onSave: (String) -> Void
    let onClose: () -> Void

    @State private var name: String

    init(initialName: String, onSave: @escaping (String) -> Void, onClose: @escaping () -> Void) {
        self.onSave = onSave
        self.onClose = onClose
        _name = State(initialValue: initialName)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Name") {
                    TextField("Name", text: $name)
                        .kitText(OSType.body)
                        .kitTestId("s03-rename-input")
                }
                Section {
                    KitButton("Save", tone: .primary, wide: true, testId: "s03-rename-save") {
                        onSave(name)
                    }
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                    .listRowBackground(Color.clear)
                }
            }
            .navigationTitle("Rename")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
        .kitTestId("s03-rename")
    }
}

/// QR code sheet for sharing a squadron's https link with another phone.
public struct SquadronQRSheet: View {
    let name: String
    let link: String
    let onClose: () -> Void

    public init(name: String, link: String, onClose: @escaping () -> Void) {
        self.name = name
        self.link = link
        self.onClose = onClose
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    QRCodeCard(text: link, label: "Show QR", side: 220, testId: "s03-qr")
                    Text("Scan this with your phone to open the squadron there.")
                        .kitText(OSType.body)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(20)
                .frame(maxWidth: .infinity)
            }
            .background(Color(.systemGroupedBackground))
            .navigationTitle(name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
        .kitTestId("s03-qr-sheet")
    }
}
