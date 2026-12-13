import ChainCore
import Foundation

struct RegistrationMember: Identifiable, Equatable {
    let key: String
    var propose = true
    var vote = true
    var execute = true

    var id: String { key }
    var permissions: StoredPermissions {
        StoredPermissions(mask: (propose ? 1 : 0) | (vote ? 2 : 0) | (execute ? 4 : 0))
    }
    var stored: StoredMember { StoredMember(key: key, permissions: permissions) }

    static func roles(_ roles: StoredPermissions) -> String {
        [roles.canInitiate ? "Propose" : nil, roles.canVote ? "Vote" : nil, roles.canExecute ? "Execute" : nil]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

enum RegistrationDelay: String, CaseIterable {
    case off = "No delay"
    case quarter = "15 minutes"
    case hour = "1 hour"
    case day = "24 hours"
    case custom = "Custom"

    func seconds(_ input: String) -> UInt32? {
        switch self {
        case .off: return 0
        case .quarter: return 900
        case .hour: return 3_600
        case .day: return 86_400
        case .custom:
            guard (1...7).contains(input.utf8.count), input.utf8.allSatisfy({ (48...57).contains($0) }),
                  let value = UInt32(input), value > 0, value <= SquadronCreationRequest.maximumDelay
            else { return nil }
            return value
        }
    }

    static func label(_ seconds: UInt32) -> String {
        for value in allCases where value.seconds("") == seconds { return value.rawValue }
        return "\(seconds) seconds"
    }
}

enum RegistrationInputError: LocalizedError, Equatable {
    case missing, invalid(Int), duplicate(Int), name, delay, limit, unavailable

    var errorDescription: String? {
        switch self {
        case .missing: return "Enter a wallet address, or paste one address per line."
        case .invalid(let line): return "Check address \(line). Use a Solana wallet address, without a link or payment details."
        case .duplicate(let line): return "Address \(line) already appears in this squadron."
        case .name: return "Use up to 40 visible characters for the name."
        case .delay: return "Enter a delay from 1 to 7,776,000 seconds, or choose No delay."
        case .limit: return "One squadron can include up to 16 wallets in this flow."
        case .unavailable: return "Finish adding the wallet or clear the address field to continue."
        }
    }
}

struct RegistrationDraft: Equatable {
    let creator: String
    private(set) var members: [RegistrationMember]
    var name = ""
    var pendingAddresses = ""
    var threshold: Int?
    var delay = RegistrationDelay.hour
    var seconds = ""
    var returnRentToVault = true

    init(creator: String) {
        self.creator = creator
        members = [RegistrationMember(key: creator)]
    }

    var voters: Int { members.filter(\.vote).count }
    var majority: Int { voters / 2 + 1 }
    var approvals: Int { threshold ?? majority }
    var localName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    var hasInput: Bool { !pendingAddresses.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    static func accepts(name: String) -> Bool {
        name.count <= 40 && name.utf8.count <= 320 && !name.unicodeScalars.contains {
            CharacterSet.controlCharacters.contains($0) || CharacterSet.illegalCharacters.contains($0)
        }
    }

    /// Apply a pasted list atomically, preserving the exact line of an invalid key.
    mutating func addMembers() throws {
        guard pendingAddresses.utf8.count <= 4_096 else { throw RegistrationInputError.limit }
        var keys = Set(members.map(\.key))
        var additions: [RegistrationMember] = []
        let lines = pendingAddresses.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        for (index, line) in lines.enumerated() {
            let key = line.trimmingCharacters(in: CharacterSet(charactersIn: " \t\r"))
            if key.isEmpty { continue }
            guard SigningWalletKey.isValid(key) else { throw RegistrationInputError.invalid(index + 1) }
            guard keys.insert(key).inserted else { throw RegistrationInputError.duplicate(index + 1) }
            guard keys.count <= SquadronCreationRequest.maximumMembers else { throw RegistrationInputError.limit }
            additions.append(RegistrationMember(key: key))
        }
        guard !additions.isEmpty else { throw RegistrationInputError.missing }
        members += additions
        pendingAddresses = ""
    }

    mutating func update(_ member: RegistrationMember) throws {
        guard member.permissions.mask != 0 else { throw SquadronCreationError.permissions }
        guard let index = members.firstIndex(where: { $0.key == member.key }) else {
            throw SquadronCreationError.invalidMember
        }
        members[index] = member
    }

    mutating func remove(_ member: RegistrationMember) throws {
        guard member.key != creator else { throw SquadronCreationError.creator }
        members.removeAll(where: { $0.key == member.key })
    }

    func checkMembers() throws {
        guard !hasInput else { throw RegistrationInputError.unavailable }
        guard Self.accepts(name: localName) else { throw RegistrationInputError.name }
        _ = try SquadronCreationRequest(
            creator: creator, members: members.map(\.stored), threshold: 1, timeLock: 0,
            returnRentToVault: returnRentToVault
        )
    }

    func request() throws -> SquadronCreationRequest {
        try checkMembers()
        guard let lock = delay.seconds(seconds) else { throw RegistrationInputError.delay }
        guard let count = UInt16(exactly: approvals) else { throw SquadronCreationError.threshold }
        return try SquadronCreationRequest(
            creator: creator, members: members.map(\.stored), threshold: count, timeLock: lock,
            returnRentToVault: returnRentToVault
        )
    }

    static func warnings(_ request: SquadronCreationRequest) -> [String] {
        var items: [String] = []
        let voters = request.members.filter { $0.permissions.canVote }.count
        if request.members.count == 1 {
            items.append("Only your wallet controls this squadron. Losing access would lock the funds.")
        } else if request.threshold == 1 {
            items.append("One voter can approve a proposal without a second vote.")
        } else if Int(request.threshold) == voters {
            items.append("All voters are required. A lost wallet could prevent future approvals.")
        }
        if request.members.count > 1, request.members.filter({ $0.permissions.canExecute }).count == 1 {
            items.append("Only one wallet can execute approved proposals.")
        }
        if request.timeLock == 0 { items.append("Execution can happen immediately after approval.") }
        if !request.returnRentToVault { items.append("Account rent cannot be reclaimed while collection is off.") }
        return items
    }
}
