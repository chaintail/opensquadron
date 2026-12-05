import ChainCore
import SwiftUI
import UIKit

/// S03 Squadrons: roster of squadrons, active switcher, rename/archive/QR actions, and add flow
/// (address, QR scan, link, discovery). Presented as a system sheet from the navigation bar.
public struct SquadronsScreen: View {
    @ObservedObject private var store: SquadronsStore
    @ObservedObject private var identity: IdentityStore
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
        self.identity = identity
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
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color(.systemGroupedBackground))
            .kitImmediateTouches()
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
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                    }
                    .background(.bar)
                }
            }
            .navigationDestination(isPresented: $showingAdd) {
                AddSquadronView(
                    store: store,
                    canDiscover: identity.mode != .none,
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
            ForEach(0..<2, id: \.self) { _ in
                HStack(spacing: 12) {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color(.tertiarySystemFill))
                        .frame(width: 36, height: 36)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Treasury Operations")
                            .kitText(OSType.label)
                        Text("2 of 3  $16,587.43")
                            .kitText(OSType.caption, numeric: true)
                    }
                    Spacer()
                }
                .padding(.vertical, 6)
                .kitLoading(true)
            }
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
                store.openSquadron(row.multisig)
                onSelectSquadron(row.multisig)
                onClose()
            } label: {
                HStack(alignment: .center, spacing: 12) {
                    Text(SquadronBook.initials(name: row.name, multisig: row.multisig))
                        .kitText(OSType.monoSmall)
                        .foregroundStyle(Color(.label))
                        .frame(width: 36, height: 36)
                        .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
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
                            Image(systemName: row.health.symbolName)
                                .font(.system(size: 9))
                                .foregroundStyle(row.health.color)
                                .accessibilityLabel(row.health.accessibleLabel)
                                .kitTestId("s03-row-\(row.multisig)-health")
                        }

                        KitFlow(spacing: 8, rowSpacing: 4) {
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

/// Add squadron step inside S03. Supports address, QR scan, link and discovery from connected key.
public struct AddSquadronView: View {
    public enum Mode: Equatable {
        case menu
        case address
        case link
        case discover
    }

    @ObservedObject private var store: SquadronsStore
    private let canDiscover: Bool
    private let onAdded: (String) -> Void

    @State private var mode: Mode
    @State private var inputText: String
    @State private var previewState: PreviewLoadState
    @State private var showingScanner = false

    public enum PreviewLoadState: Equatable {
        case idle
        case loading
        case loaded(SquadronPreview)
        case invalid
    }

    public init(
        store: SquadronsStore = .shared,
        canDiscover: Bool = true,
        initialMode: Mode = .menu,
        initialInput: String = "",
        initialPreviewState: PreviewLoadState = .idle,
        onAdded: @escaping (String) -> Void = { _ in }
    ) {
        self.store = store
        self.canDiscover = canDiscover
        self.onAdded = onAdded
        _mode = State(initialValue: initialMode)
        _inputText = State(initialValue: initialInput)
        _previewState = State(initialValue: initialPreviewState)
    }

    private var navTitle: String {
        switch mode {
        case .menu: return "Add squadron"
        case .address: return "Paste address"
        case .link: return "Paste link"
        case .discover: return "Find with my key"
        }
    }

    public var body: some View {
        List {
            switch mode {
            case .menu:
                menuSection
            case .address, .link:
                inputSection
                previewSection
            case .discover:
                discoverSection
            }
        }
        .listStyle(.insetGrouped)
        .kitImmediateTouches()
        .navigationTitle(navTitle)
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showingScanner) {
            QRScannerSheet(
                title: "Scan QR",
                onCode: { value in
                    showingScanner = false
                    inputText = value
                    mode = .address
                    Task { await verifyInput(value) }
                },
                onClose: { showingScanner = false }
            )
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s03-add-sheet")
    }

    private var menuSection: some View {
        Section {
            optionRow(title: "Paste address", symbol: "doc.on.clipboard", note: nil, disabled: false, testId: "s03-add-paste") {
                inputText = ""
                previewState = .idle
                mode = .address
            }
            optionRow(title: "Scan QR", symbol: "qrcode.viewfinder", note: nil, disabled: false, testId: "s03-add-scan") {
                showingScanner = true
            }
            optionRow(title: "Paste link", symbol: "link", note: nil, disabled: false, testId: "s03-add-link") {
                inputText = ""
                previewState = .idle
                mode = .link
            }
            optionRow(
                title: "Find with my key",
                symbol: "magnifyingglass",
                note: canDiscover ? nil : "Connect a wallet first",
                disabled: !canDiscover,
                testId: "s03-add-discover"
            ) {
                mode = .discover
            }
        }
    }

    private func optionRow(
        title: String,
        symbol: String,
        note: String?,
        disabled: Bool,
        testId: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.body.weight(.medium))
                    .foregroundStyle(disabled ? Color(.tertiaryLabel) : Color.secondary)
                    .frame(width: 28, height: 28)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .kitText(OSType.label)
                        .foregroundStyle(disabled ? Color.secondary : Color.primary)
                    if let note {
                        Text(note)
                            .kitText(OSType.caption)
                            .foregroundStyle(.secondary)
                    }
                }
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
        .disabled(disabled)
        .kitTestId(testId)
    }

    private var inputSection: some View {
        Section(mode == .address ? "Address" : "Paste link") {
            HStack(spacing: 8) {
                TextField(mode == .address ? "7xKX…gAsU" : "https://", text: $inputText)
                    .kitText(OSType.mono)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onChange(of: inputText) { next in
                        Task { await verifyInput(next) }
                    }
                    .kitTestId("s03-input")
                Button("Paste") {
                    if let text = UIPasteboard.general.string {
                        inputText = text
                    }
                }
                .font(.subheadline.weight(.medium))
                .frame(minHeight: 44)
            }
        }
    }

    @ViewBuilder
    private var previewSection: some View {
        switch previewState {
        case .idle:
            EmptyView()
        case .loading:
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Treasury Operations")
                        .kitText(OSType.label)
                    Text("2 of 3  4 members  2 vaults")
                        .kitText(OSType.caption, numeric: true)
                }
                .padding(.vertical, 6)
                .kitLoading(true)
                .kitTestId("s03-preview-loading")
            }
        case .invalid:
            Section {
                Label {
                    Text("That is not a Squads multisig.")
                        .kitText(OSType.bodySmall)
                } icon: {
                    Image(systemName: "xmark.octagon.fill")
                        .foregroundStyle(.red)
                }
                .foregroundStyle(.primary)
                .kitTestId("s03-invalid")
            }
        case .loaded(let preview):
            Section {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 10) {
                        Text(SquadronBook.initials(name: preview.name, multisig: preview.multisig))
                            .kitText(OSType.monoSmall)
                            .foregroundStyle(.primary)
                            .frame(width: 34, height: 34)
                            .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .accessibilityHidden(true)
                        Text(preview.name ?? "Unnamed")
                            .kitText(OSType.label)
                            .foregroundStyle(preview.name == nil ? Color.secondary : Color.primary)
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        Text(KitTime.shortKey(preview.multisig))
                            .kitText(OSType.mono)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }

                    HStack(spacing: 12) {
                        Text("\(preview.threshold) of \(preview.memberCount)")
                        Text("\(preview.memberCount) \(preview.memberCount == 1 ? "member" : "members")")
                        Text("\(preview.vaultCount) \(preview.vaultCount == 1 ? "vault" : "vaults")")
                    }
                    .kitText(OSType.caption, numeric: true)
                    .foregroundStyle(.secondary)

                    Label {
                        Text("Read from 2 endpoints")
                            .kitText(OSType.caption)
                    } icon: {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(.green)
                    }
                    .foregroundStyle(.primary)

                    if store.allListedKeys.contains(preview.multisig) {
                        ToneTag("Already added", tone: .muted, showGlyph: false, testId: "s03-preview-listed")
                    } else {
                        KitButton("Add", tone: .primary, wide: true, testId: "s03-preview-add") {
                            store.addSquadron(preview.multisig, preview: preview)
                            onAdded(preview.multisig)
                        }
                    }
                }
                .padding(.vertical, 6)
                .kitTestId("s03-preview")
            }
        }
    }

    private var discoverSection: some View {
        Section {
            if store.listedItems.isEmpty {
                Text("No squadrons for this key.")
                    .kitText(OSType.body)
                    .foregroundStyle(.secondary)
                    .kitTestId("s03-discover-empty")
            } else {
                ForEach(store.listedItems, id: \.multisig.value) { item in
                    let multisig = item.multisig.value
                    let alreadyAdded = store.allListedKeys.contains(multisig)
                    let displayName = store.name(for: multisig) ?? item.name
                    HStack(spacing: 12) {
                        Text(SquadronBook.initials(name: displayName, multisig: multisig))
                            .kitText(OSType.monoSmall)
                            .foregroundStyle(.primary)
                            .frame(width: 34, height: 34)
                            .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .accessibilityHidden(true)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(displayName ?? KitTime.shortKey(multisig))
                                .kitText(displayName == nil ? OSType.mono : OSType.label)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            Text("\(item.threshold) of \(item.memberCount)")
                                .kitText(OSType.caption, numeric: true)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }

                        Spacer(minLength: 8)

                        if alreadyAdded {
                            Text("Already added")
                                .kitText(OSType.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            KitButton("Add", tone: .secondary, small: true, testId: "s03-discover-\(multisig)-add") {
                                store.addSquadron(multisig)
                                onAdded(multisig)
                            }
                        }
                    }
                    .frame(minHeight: 48)
                    .kitTestId("s03-discover-\(multisig)")
                }
            }
        }
        .kitTestId("s03-discover")
    }

    private func verifyInput(_ raw: String) async {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            previewState = .idle
            return
        }
        guard let multisig = SquadronBook.parseInput(trimmed) else {
            previewState = .invalid
            return
        }
        previewState = .loading
        do {
            let preview = try await store.verifyPreview(multisig: multisig)
            previewState = .loaded(preview)
        } catch {
            previewState = .invalid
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
