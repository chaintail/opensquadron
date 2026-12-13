import ChainCore
import Foundation
import SwiftUI

struct SendContact: Identifiable, Codable, Equatable, Sendable {
    let name: String
    let address: String
    var id: String { address }

    static func validAddress(_ text: String) -> Bool {
        guard (32...44).contains(text.utf8.count),
              ![DecodePrograms.system, DecodePrograms.token, DecodePrograms.token2022,
                DecodePrograms.associatedToken, DecodePrograms.computeBudget, SquadsPda.programId].contains(text)
        else { return false }
        return (try? Base58.decodePublicKey(text)) != nil
    }

    static func validName(_ text: String) -> Bool {
        (1...48).contains(text.count) && text.utf8.count <= 160 &&
        text == text.trimmingCharacters(in: .whitespacesAndNewlines) &&
        text.rangeOfCharacter(from: .controlCharacters) == nil
    }

    static func scannedAddress(_ raw: String) -> String? {
        var address = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if address.lowercased().hasPrefix("solana:") { address = String(address.dropFirst(7)) }
        // Never strip an amount, token or other payment parameter from a QR request.
        return validAddress(address) ? address : nil
    }

    func matches(_ search: String) -> Bool {
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return term.isEmpty || address.hasPrefix(term) || name.localizedCaseInsensitiveContains(term)
    }
}

enum ContactError: LocalizedError, Equatable {
    case invalidName, invalidAddress, duplicateName, duplicateAddress, changed, storage

    var errorDescription: String? {
        switch self {
        case .invalidName: return "Enter a name with up to 48 characters."
        case .invalidAddress: return "Use a Solana wallet or vault address."
        case .duplicateName: return "Choose a different name. This one is already saved."
        case .duplicateAddress: return "This address is already saved."
        case .changed: return "This contact changed. Open it again to edit."
        case .storage: return "Saved contacts are unavailable on this device."
        }
    }
}

/// Local names never alter transaction data. They are scoped to the active squadron,
/// and a rename cannot change an address that has already been reviewed.
@MainActor
final class SendAddressBook: ObservableObject {
    static let shared = SendAddressBook()
    @Published private(set) var revision = 0
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    private func key(_ squadron: String) -> String { "opensquadron.contacts.v1." + squadron }

    private func validate(_ contacts: [SendContact], for squadron: String) throws {
        var names = Set<String>()
        var addresses = Set<String>()
        for item in contacts {
            guard SendContact.validName(item.name) else { throw ContactError.invalidName }
            guard item.address != squadron, SendContact.validAddress(item.address) else {
                throw ContactError.invalidAddress
            }
            let name = item.name.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
            guard names.insert(name).inserted else { throw ContactError.duplicateName }
            guard addresses.insert(item.address).inserted else { throw ContactError.duplicateAddress }
        }
    }

    func contacts(in squadron: String) throws -> [SendContact] {
        guard (try? Base58.decodePublicKey(squadron)) != nil else { throw ContactError.invalidAddress }
        guard let stored = defaults.object(forKey: key(squadron)) else { return [] }
        guard let data = stored as? Data, let contacts = try? JSONDecoder().decode([SendContact].self, from: data)
        else { throw ContactError.storage }
        do { try validate(contacts, for: squadron) } catch { throw ContactError.storage }
        return contacts.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    func save(_ contact: SendContact, in squadron: String, replacing original: SendContact? = nil) throws {
        var all = try contacts(in: squadron)
        if let original {
            guard original.address == contact.address, let position = all.firstIndex(of: original) else {
                throw ContactError.changed
            }
            all[position] = contact
        } else {
            all.append(contact)
        }
        try validate(all, for: squadron)
        try persist(all, in: squadron)
    }

    func remove(_ contact: SendContact, in squadron: String) throws {
        var all = try contacts(in: squadron)
        guard let position = all.firstIndex(of: contact) else { throw ContactError.changed }
        all.remove(at: position)
        try persist(all, in: squadron)
    }

    private func persist(_ contacts: [SendContact], in squadron: String) throws {
        let data = try JSONEncoder().encode(contacts)
        defaults.set(data, forKey: key(squadron))
        guard defaults.data(forKey: key(squadron)) == data else { throw ContactError.storage }
        revision &+= 1
    }

    func suggestions(in snapshot: SquadronSnapshot) -> [SendContact] {
        let saved = (try? contacts(in: snapshot.multisig.value)) ?? []
        let addresses = Set(saved.map(\.address))
        let members: [SendContact] = snapshot.members.compactMap { member in
            let address = member.key.value
            guard !addresses.contains(address), SendContact.validAddress(address) else { return nil }
            let alias = member.label.flatMap { SendContact.validName($0) ? $0 : nil }
            return SendContact(name: alias ?? "Member · \(KitTime.shortKey(address))", address: address)
        }
        return saved + members
    }
}
