import Foundation

public enum SquadronCreationError: Error, Equatable, Sendable, LocalizedError {
    case memberCount, invalidMember, duplicate, creator, permissions, proposer, executor, threshold, timeLock
    case occupied, config, wallet, transaction, simulation, changed, signature, receipt
    case insufficient(missingLamports: UInt64)

    public var errorDescription: String? {
        switch self {
        case .memberCount: return "Choose between 1 and 16 wallet members."
        case .invalidMember: return "Enter a complete Solana wallet address for every member."
        case .duplicate: return "Each wallet can appear only once."
        case .creator: return "Keep your connected wallet on the member list."
        case .permissions: return "Give each member at least one role."
        case .proposer: return "Keep at least one proposer who can also vote or execute."
        case .executor: return "Give at least one member permission to execute."
        case .threshold: return "Choose at least one approval and no more than the number of voters."
        case .timeLock: return "Choose a time lock of up to 90 days."
        case .occupied: return "The new squadron or vault address is already in use. Start a new review."
        case .config: return "The Squads creation fee or recipient could not be verified."
        case .wallet: return "Choose a regular Solana wallet to pay for the squadron."
        case .transaction: return "The transaction did not match your members and rules. Nothing was sent."
        case .simulation: return "The two simulations did not confirm the expected squadron and costs."
        case .changed: return "The fee, balance or account details changed. Start a new review."
        case .signature: return "The wallet response changed a signature or the transaction. Nothing was sent."
        case .receipt: return "The saved creation receipt could not be verified. Check the squadron before trying again."
        case .insufficient(let amount): return "Add \(amount) lamports to the connected wallet to cover the cost and its reserve."
        }
    }
}

/// Creation has no external configuration authority. The only choices for
/// reclaiming rent are the team's first vault or disabling reclamation.
public struct SquadronCreationRequest: Sendable, Equatable {
    public static let maximumMembers = 16
    public static let maximumDelay: UInt32 = 7_776_000
    public let creator: String
    public let members: [StoredMember]
    public let threshold: UInt16
    public let timeLock: UInt32
    public let returnRentToVault: Bool

    public init(
        creator: String, members: [StoredMember], threshold: UInt16, timeLock: UInt32,
        returnRentToVault: Bool
    ) throws {
        guard (1...Self.maximumMembers).contains(members.count) else { throw SquadronCreationError.memberCount }
        guard Set(members.map(\.key)).count == members.count else { throw SquadronCreationError.duplicate }
        guard members.contains(where: { $0.key == creator }) else { throw SquadronCreationError.creator }
        guard members.allSatisfy({ SigningWalletKey.isValid($0.key) }) else { throw SquadronCreationError.invalidMember }
        guard members.allSatisfy({ (1...7).contains($0.permissions.mask) }) else { throw SquadronCreationError.permissions }
        // At least one member must be able to create a proposal through this app.
        guard members.contains(where: {
            $0.permissions.canInitiate && ($0.permissions.canVote || $0.permissions.canExecute)
        }) else { throw SquadronCreationError.proposer }
        guard members.contains(where: { $0.permissions.canExecute }) else { throw SquadronCreationError.executor }
        guard threshold > 0, Int(threshold) <= members.filter({ $0.permissions.canVote }).count
        else { throw SquadronCreationError.threshold }
        guard timeLock <= Self.maximumDelay else { throw SquadronCreationError.timeLock }
        self.creator = creator
        self.members = members
        self.threshold = threshold
        self.timeLock = timeLock
        self.returnRentToVault = returnRentToVault
    }

    // Multisig::size reserves the optional collector's 32 bytes even when absent.
    var allocation: Int { 132 + 33 * members.count }

    func sortedMembers() throws -> [StoredMember] {
        try members.map { (try Base58.decodePublicKey($0.key), $0) }
            .sorted { $0.0.lexicographicallyPrecedes($1.0) }
            .map { $0.1 }
    }
}
