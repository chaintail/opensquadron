import ChainCore
import SwiftUI

struct AddressBookFeature: Feature {
    var route: String { "address-book" }
    var title: String { "Address book" }
    var placement: Placement { .pushed }
    var screenId: String { "address-book" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { data in
            if let address = data.target?.multisig {
                SendContactList(multisig: address, snapshot: data.overview?.snapshot, picking: false) { contact in
                    nav.open(SendFeature(), ["recipient": contact.address])
                }
            }
        }
    }
}

private struct ContactEdit: Identifiable {
    let id = UUID()
    let original: SendContact?
    let address: String
}

struct SendContactList: View {
    let multisig: String
    let snapshot: SquadronSnapshot?
    let picking: Bool
    let onSelect: (SendContact) -> Void

    @ObservedObject private var book = SendAddressBook.shared
    @State private var query = ""
    @State private var editing: ContactEdit?
    @State private var deleting: SendContact?
    @State private var message: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let stored = try? book.contacts(in: multisig)
        let saved = (stored ?? []).filter { $0.matches(query) }
        let keys = Set((stored ?? []).map(\.address))
        let members = snapshot.flatMap { $0.multisig.value == multisig ? $0 : nil }
            .map { book.suggestions(in: $0).filter { !keys.contains($0.address) && $0.matches(query) } } ?? []
        List {
            Section {
                Button {
                    editing = ContactEdit(original: nil, address: "")
                } label: {
                    Label("Add contact", systemImage: "person.crop.circle.badge.plus")
                        .frame(minHeight: TreasuryStyle.target)
                }
                .disabled(stored == nil)
                .kitTestId("contact-add")
                if stored == nil {
                    Label(ContactError.storage.localizedDescription, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.secondary)
                }
            } footer: {
                Text("Contacts stay on this device and belong to this squadron.")
            }
            if !saved.isEmpty {
                Section("Saved") {
                    ForEach(saved) { contact in
                        row(contact, saved: true)
                            .swipeActions(allowsFullSwipe: false) {
                                Button("Delete", role: .destructive) { deleting = contact }
                                Button("Rename") { edit(contact) }.tint(TreasuryStyle.accent)
                            }
                    }
                }
            }
            if !members.isEmpty {
                Section("Members") {
                    ForEach(members) { row($0, saved: false) }
                }
            }
            if members.isEmpty && saved.isEmpty && stored != nil {
                Section {
                    Text(query.isEmpty ? "Save a wallet or vault address for your next transfer." : "No matching contacts.")
                        .foregroundStyle(TreasuryStyle.muted)
                }
            }
        }
        .treasuryList()
        .searchable(text: $query, prompt: "Name or address")
        .navigationTitle(picking ? "Choose recipient" : "Address book")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if picking {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .sheet(item: $editing) { item in
            SendContactEditor(multisig: multisig, original: item.original, address: item.address)
        }
        .confirmationDialog(
            "Delete \(deleting?.name ?? "contact")?",
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            titleVisibility: .visible, presenting: deleting
        ) { item in
            Button("Delete contact", role: .destructive) {
                do { try book.remove(item, in: multisig) } catch { message = error.localizedDescription }
            }
            Button("Cancel", role: .cancel) {}
        } message: { item in Text(item.address) }
        .alert("Couldn’t update contact", isPresented: Binding(
            get: { message != nil }, set: { if !$0 { message = nil } }
        )) { Button("OK", role: .cancel) {} } message: { Text(message ?? "") }
    }

    private func edit(_ contact: SendContact) {
        editing = ContactEdit(original: contact, address: contact.address)
    }

    private func row(_ contact: SendContact, saved: Bool) -> some View {
        HStack(spacing: TreasuryStyle.gap) {
            Button {
                onSelect(contact)
                if picking { dismiss() }
            } label: {
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    Text(contact.name).font(.headline).foregroundStyle(.primary)
                    Text(contact.address)
                        .font(.footnote.monospaced())
                        .foregroundStyle(TreasuryStyle.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(picking ? "Choose this address" : "Start a transfer to this address")
            Menu {
                Button("Copy address") { UIPasteboard.general.string = contact.address }
                if saved {
                    Button("Rename") { edit(contact) }
                    Button("Delete", role: .destructive) { deleting = contact }
                } else {
                    Button("Save contact") { editing = ContactEdit(original: nil, address: contact.address) }
                }
            } label: {
                Image(systemName: "ellipsis.circle")
                    .frame(width: TreasuryStyle.target, height: TreasuryStyle.target)
            }
            .accessibilityLabel("Actions for \(contact.name)")
        }
    }
}

struct SendContactEditor: View {
    let multisig: String
    let original: SendContact?
    private let fixedAddress: Bool
    @State private var name: String
    @State private var address: String
    @State private var scanning = false
    @State private var message: String?
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss
    private enum Field { case name, address }

    init(multisig: String, original: SendContact? = nil, address: String = "") {
        self.multisig = multisig
        self.original = original
        fixedAddress = original != nil || !address.isEmpty
        _name = State(initialValue: original?.name ?? "")
        _address = State(initialValue: original?.address ?? address)
    }

    private var item: SendContact {
        SendContact(name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                    address: address.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Name") {
                    TextField("Contact name", text: $name)
                        .textInputAutocapitalization(.words)
                        .focused($focus, equals: .name)
                        .submitLabel(fixedAddress ? .done : .next)
                        .onSubmit { focus = fixedAddress ? nil : .address }
                        .frame(minHeight: TreasuryStyle.target)
                }
                Section {
                    if fixedAddress {
                        ReviewKey("Wallet or vault", address)
                    } else {
                        TextField("Wallet or vault address", text: $address, axis: .vertical)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.body.monospaced())
                            .focused($focus, equals: .address)
                            .frame(minHeight: TreasuryStyle.target)
                        Button {
                            focus = nil
                            scanning = true
                        } label: { Label("Scan address", systemImage: "qrcode.viewfinder") }
                    }
                } footer: {
                    Text("Check the full address with the recipient before saving it.")
                }
                if let message {
                    Label(message, systemImage: "exclamationmark.circle").foregroundStyle(.red)
                }
            }
            .treasuryList()
            .navigationTitle(original == nil ? "Add contact" : "Rename contact")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        do {
                            try SendAddressBook.shared.save(item, in: multisig, replacing: original)
                            dismiss()
                        } catch { message = error.localizedDescription }
                    }
                    .disabled(item.name.isEmpty || item.address.isEmpty)
                    .keyboardShortcut(.defaultAction)
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("Done") { focus = nil }
                }
            }
            .sheet(isPresented: $scanning) {
                QRScannerSheet(title: "Scan address") { code in
                    scanning = false
                    guard let value = SendContact.scannedAddress(code) else {
                        message = ContactError.invalidAddress.localizedDescription
                        return
                    }
                    address = value
                    message = nil
                } onClose: { scanning = false }
            }
        }
    }
}
