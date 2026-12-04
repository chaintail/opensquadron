import Foundation

/// Errors raised when decoding or validating Squads v4 on-chain accounts.
public enum AccountDecodeError: Error, Sendable, Equatable, LocalizedError {
    case invalidOwner(expected: String, actual: String)
    case executableAccount(String)
    case unknownDiscriminator
    case unexpectedAccountType(expected: SquadsAccountKind, actual: SquadsAccountKind)
    case malformedData(String)
    case identityMismatch(String)
    case invalidConfiguration(String)

    public var errorDescription: String? {
        switch self {
        case .invalidOwner(let expected, let actual):
            return "Account owner \(actual) does not match Squads program \(expected)"
        case .executableAccount(let address):
            return "Executable account cannot be decoded as Squads state: \(address)"
        case .unknownDiscriminator:
            return "Unknown Squads account discriminator"
        case .unexpectedAccountType(let expected, let actual):
            return "Expected \(expected.rawValue) account, received \(actual.rawValue)"
        case .malformedData(let detail):
            return "Malformed Squads account data: \(detail)"
        case .identityMismatch(let detail):
            return "Squads account identity mismatch: \(detail)"
        case .invalidConfiguration(let detail):
            return "Invalid Squads account configuration: \(detail)"
        }
    }
}

/// The nine on-chain account types defined by Squads Protocol v4.
public enum SquadsAccountKind: String, Sendable, Equatable, Codable, CaseIterable {
    case multisig = "Multisig"
    case proposal = "Proposal"
    case vaultTransaction = "VaultTransaction"
    case configTransaction = "ConfigTransaction"
    case spendingLimit = "SpendingLimit"
    case batch = "Batch"
    case vaultBatchTransaction = "VaultBatchTransaction"
    case transactionBuffer = "TransactionBuffer"
    case programConfig = "ProgramConfig"
}

public struct StoredPermissions: Sendable, Equatable, Codable {
    public let mask: UInt8

    public init(mask: UInt8) {
        self.mask = mask
    }

    public var canInitiate: Bool { (mask & 1) != 0 }
    public var canVote: Bool { (mask & 2) != 0 }
    public var canExecute: Bool { (mask & 4) != 0 }
}

public struct StoredMember: Sendable, Equatable, Codable {
    public let key: String
    public let permissions: StoredPermissions

    public init(key: String, permissions: StoredPermissions) {
        self.key = key
        self.permissions = permissions
    }
}

public struct MultisigAccount: Sendable, Equatable, Codable {
    public let createKey: String
    public let configAuthority: String
    public let threshold: UInt16
    public let timeLock: UInt32
    public let transactionIndex: String
    public let staleTransactionIndex: String
    public let rentCollector: String?
    public let bump: UInt8
    public let members: [StoredMember]

    public init(
        createKey: String,
        configAuthority: String,
        threshold: UInt16,
        timeLock: UInt32,
        transactionIndex: String,
        staleTransactionIndex: String,
        rentCollector: String?,
        bump: UInt8,
        members: [StoredMember]
    ) {
        self.createKey = createKey
        self.configAuthority = configAuthority
        self.threshold = threshold
        self.timeLock = timeLock
        self.transactionIndex = transactionIndex
        self.staleTransactionIndex = staleTransactionIndex
        self.rentCollector = rentCollector
        self.bump = bump
        self.members = members
    }

    private enum CodingKeys: String, CodingKey {
        case createKey, configAuthority, threshold, timeLock, transactionIndex
        case staleTransactionIndex, rentCollector, bump, members
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(createKey, forKey: .createKey)
        try container.encode(configAuthority, forKey: .configAuthority)
        try container.encode(threshold, forKey: .threshold)
        try container.encode(timeLock, forKey: .timeLock)
        try container.encode(transactionIndex, forKey: .transactionIndex)
        try container.encode(staleTransactionIndex, forKey: .staleTransactionIndex)
        // Always emit explicit null when rentCollector is nil to match SDK/vector JSON.
        try container.encode(rentCollector, forKey: .rentCollector)
        try container.encode(bump, forKey: .bump)
        try container.encode(members, forKey: .members)
    }
}

public enum StoredProposalStatus: Sendable, Equatable, Codable {
    case draft(timestamp: String)
    case active(timestamp: String)
    case rejected(timestamp: String)
    case approved(timestamp: String)
    case executing
    case executed(timestamp: String)
    case cancelled(timestamp: String)

    private enum CodingKeys: String, CodingKey {
        case kind = "__kind"
        case timestamp
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "Draft":
            self = .draft(timestamp: try container.decode(String.self, forKey: .timestamp))
        case "Active":
            self = .active(timestamp: try container.decode(String.self, forKey: .timestamp))
        case "Rejected":
            self = .rejected(timestamp: try container.decode(String.self, forKey: .timestamp))
        case "Approved":
            self = .approved(timestamp: try container.decode(String.self, forKey: .timestamp))
        case "Executing":
            self = .executing
        case "Executed":
            self = .executed(timestamp: try container.decode(String.self, forKey: .timestamp))
        case "Cancelled":
            self = .cancelled(timestamp: try container.decode(String.self, forKey: .timestamp))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown ProposalStatus kind \(kind)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .draft(let ts):
            try container.encode("Draft", forKey: .kind)
            try container.encode(ts, forKey: .timestamp)
        case .active(let ts):
            try container.encode("Active", forKey: .kind)
            try container.encode(ts, forKey: .timestamp)
        case .rejected(let ts):
            try container.encode("Rejected", forKey: .kind)
            try container.encode(ts, forKey: .timestamp)
        case .approved(let ts):
            try container.encode("Approved", forKey: .kind)
            try container.encode(ts, forKey: .timestamp)
        case .executing:
            try container.encode("Executing", forKey: .kind)
        case .executed(let ts):
            try container.encode("Executed", forKey: .kind)
            try container.encode(ts, forKey: .timestamp)
        case .cancelled(let ts):
            try container.encode("Cancelled", forKey: .kind)
            try container.encode(ts, forKey: .timestamp)
        }
    }
}

public struct ProposalAccount: Sendable, Equatable, Codable {
    public let multisig: String
    public let transactionIndex: String
    public let status: StoredProposalStatus
    public let bump: UInt8
    public let approved: [String]
    public let rejected: [String]
    public let cancelled: [String]

    public init(
        multisig: String,
        transactionIndex: String,
        status: StoredProposalStatus,
        bump: UInt8,
        approved: [String],
        rejected: [String],
        cancelled: [String]
    ) {
        self.multisig = multisig
        self.transactionIndex = transactionIndex
        self.status = status
        self.bump = bump
        self.approved = approved
        self.rejected = rejected
        self.cancelled = cancelled
    }
}

public struct StoredInstruction: Sendable, Equatable, Codable {
    public let programIdIndex: UInt8
    public let accountIndexes: [UInt8]
    public let data: [UInt8]

    public init(programIdIndex: UInt8, accountIndexes: [UInt8], data: [UInt8]) {
        self.programIdIndex = programIdIndex
        self.accountIndexes = accountIndexes
        self.data = data
    }
}

public struct StoredAddressTableLookup: Sendable, Equatable, Codable {
    public let accountKey: String
    public let writableIndexes: [UInt8]
    public let readonlyIndexes: [UInt8]

    public init(accountKey: String, writableIndexes: [UInt8], readonlyIndexes: [UInt8]) {
        self.accountKey = accountKey
        self.writableIndexes = writableIndexes
        self.readonlyIndexes = readonlyIndexes
    }
}

public struct StoredMessage: Sendable, Equatable, Codable {
    public let numSigners: UInt8
    public let numWritableSigners: UInt8
    public let numWritableNonSigners: UInt8
    public let accountKeys: [String]
    public let instructions: [StoredInstruction]
    public let addressTableLookups: [StoredAddressTableLookup]

    public init(
        numSigners: UInt8,
        numWritableSigners: UInt8,
        numWritableNonSigners: UInt8,
        accountKeys: [String],
        instructions: [StoredInstruction],
        addressTableLookups: [StoredAddressTableLookup]
    ) {
        self.numSigners = numSigners
        self.numWritableSigners = numWritableSigners
        self.numWritableNonSigners = numWritableNonSigners
        self.accountKeys = accountKeys
        self.instructions = instructions
        self.addressTableLookups = addressTableLookups
    }
}

public struct VaultTransactionAccount: Sendable, Equatable, Codable {
    public let multisig: String
    public let creator: String
    public let index: String
    public let bump: UInt8
    public let vaultIndex: UInt8
    public let vaultBump: UInt8
    public let ephemeralSignerBumps: [UInt8]
    public let message: StoredMessage

    public init(
        multisig: String,
        creator: String,
        index: String,
        bump: UInt8,
        vaultIndex: UInt8,
        vaultBump: UInt8,
        ephemeralSignerBumps: [UInt8],
        message: StoredMessage
    ) {
        self.multisig = multisig
        self.creator = creator
        self.index = index
        self.bump = bump
        self.vaultIndex = vaultIndex
        self.vaultBump = vaultBump
        self.ephemeralSignerBumps = ephemeralSignerBumps
        self.message = message
    }
}

public enum StoredConfigAction: Sendable, Equatable, Codable {
    case addMember(newMember: StoredMember)
    case removeMember(oldMember: String)
    case changeThreshold(newThreshold: UInt16)
    case setTimeLock(newTimeLock: UInt32)
    case addSpendingLimit(
        createKey: String,
        vaultIndex: UInt8,
        mint: String,
        amount: String,
        period: UInt8,
        members: [String],
        destinations: [String]
    )
    case removeSpendingLimit(spendingLimit: String)
    case setRentCollector(newRentCollector: String?)

    private enum CodingKeys: String, CodingKey {
        case kind = "__kind"
        case newMember, oldMember, newThreshold, newTimeLock
        case createKey, vaultIndex, mint, amount, period, members, destinations
        case spendingLimit, newRentCollector
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try container.decode(String.self, forKey: .kind)
        switch kind {
        case "AddMember":
            self = .addMember(newMember: try container.decode(StoredMember.self, forKey: .newMember))
        case "RemoveMember":
            self = .removeMember(oldMember: try container.decode(String.self, forKey: .oldMember))
        case "ChangeThreshold":
            self = .changeThreshold(newThreshold: try container.decode(UInt16.self, forKey: .newThreshold))
        case "SetTimeLock":
            self = .setTimeLock(newTimeLock: try container.decode(UInt32.self, forKey: .newTimeLock))
        case "AddSpendingLimit":
            self = .addSpendingLimit(
                createKey: try container.decode(String.self, forKey: .createKey),
                vaultIndex: try container.decode(UInt8.self, forKey: .vaultIndex),
                mint: try container.decode(String.self, forKey: .mint),
                amount: try container.decode(String.self, forKey: .amount),
                period: try container.decode(UInt8.self, forKey: .period),
                members: try container.decode([String].self, forKey: .members),
                destinations: try container.decode([String].self, forKey: .destinations)
            )
        case "RemoveSpendingLimit":
            self = .removeSpendingLimit(spendingLimit: try container.decode(String.self, forKey: .spendingLimit))
        case "SetRentCollector":
            self = .setRentCollector(newRentCollector: try container.decodeIfPresent(String.self, forKey: .newRentCollector))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: container,
                debugDescription: "Unknown ConfigAction kind \(kind)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .addMember(let member):
            try container.encode("AddMember", forKey: .kind)
            try container.encode(member, forKey: .newMember)
        case .removeMember(let oldMember):
            try container.encode("RemoveMember", forKey: .kind)
            try container.encode(oldMember, forKey: .oldMember)
        case .changeThreshold(let newThreshold):
            try container.encode("ChangeThreshold", forKey: .kind)
            try container.encode(newThreshold, forKey: .newThreshold)
        case .setTimeLock(let newTimeLock):
            try container.encode("SetTimeLock", forKey: .kind)
            try container.encode(newTimeLock, forKey: .newTimeLock)
        case .addSpendingLimit(let createKey, let vaultIndex, let mint, let amount, let period, let members, let destinations):
            try container.encode("AddSpendingLimit", forKey: .kind)
            try container.encode(createKey, forKey: .createKey)
            try container.encode(vaultIndex, forKey: .vaultIndex)
            try container.encode(mint, forKey: .mint)
            try container.encode(amount, forKey: .amount)
            try container.encode(period, forKey: .period)
            try container.encode(members, forKey: .members)
            try container.encode(destinations, forKey: .destinations)
        case .removeSpendingLimit(let spendingLimit):
            try container.encode("RemoveSpendingLimit", forKey: .kind)
            try container.encode(spendingLimit, forKey: .spendingLimit)
        case .setRentCollector(let newRentCollector):
            try container.encode("SetRentCollector", forKey: .kind)
            try container.encode(newRentCollector, forKey: .newRentCollector)
        }
    }
}

public struct ConfigTransactionAccount: Sendable, Equatable, Codable {
    public let multisig: String
    public let creator: String
    public let index: String
    public let bump: UInt8
    public let actions: [StoredConfigAction]

    public init(
        multisig: String,
        creator: String,
        index: String,
        bump: UInt8,
        actions: [StoredConfigAction]
    ) {
        self.multisig = multisig
        self.creator = creator
        self.index = index
        self.bump = bump
        self.actions = actions
    }
}

public struct SpendingLimitAccount: Sendable, Equatable, Codable {
    public let multisig: String
    public let createKey: String
    public let vaultIndex: UInt8
    public let mint: String
    public let amount: String
    public let period: UInt8
    public let remainingAmount: String
    public let lastReset: String
    public let bump: UInt8
    public let members: [String]
    public let destinations: [String]

    public init(
        multisig: String,
        createKey: String,
        vaultIndex: UInt8,
        mint: String,
        amount: String,
        period: UInt8,
        remainingAmount: String,
        lastReset: String,
        bump: UInt8,
        members: [String],
        destinations: [String]
    ) {
        self.multisig = multisig
        self.createKey = createKey
        self.vaultIndex = vaultIndex
        self.mint = mint
        self.amount = amount
        self.period = period
        self.remainingAmount = remainingAmount
        self.lastReset = lastReset
        self.bump = bump
        self.members = members
        self.destinations = destinations
    }
}

public struct BatchAccount: Sendable, Equatable, Codable {
    public let multisig: String
    public let creator: String
    public let index: String
    public let bump: UInt8
    public let vaultIndex: UInt8
    public let vaultBump: UInt8
    public let size: UInt32
    public let executedTransactionIndex: UInt32

    public init(
        multisig: String,
        creator: String,
        index: String,
        bump: UInt8,
        vaultIndex: UInt8,
        vaultBump: UInt8,
        size: UInt32,
        executedTransactionIndex: UInt32
    ) {
        self.multisig = multisig
        self.creator = creator
        self.index = index
        self.bump = bump
        self.vaultIndex = vaultIndex
        self.vaultBump = vaultBump
        self.size = size
        self.executedTransactionIndex = executedTransactionIndex
    }
}

public struct VaultBatchTransactionAccount: Sendable, Equatable, Codable {
    public let bump: UInt8
    public let ephemeralSignerBumps: [UInt8]
    public let message: StoredMessage

    public init(bump: UInt8, ephemeralSignerBumps: [UInt8], message: StoredMessage) {
        self.bump = bump
        self.ephemeralSignerBumps = ephemeralSignerBumps
        self.message = message
    }
}

public struct TransactionBufferAccount: Sendable, Equatable, Codable {
    public let multisig: String
    public let creator: String
    public let bufferIndex: UInt8
    public let vaultIndex: UInt8
    public let finalBufferHash: [UInt8]
    public let finalBufferSize: UInt16
    public let buffer: [UInt8]

    public init(
        multisig: String,
        creator: String,
        bufferIndex: UInt8,
        vaultIndex: UInt8,
        finalBufferHash: [UInt8],
        finalBufferSize: UInt16,
        buffer: [UInt8]
    ) {
        self.multisig = multisig
        self.creator = creator
        self.bufferIndex = bufferIndex
        self.vaultIndex = vaultIndex
        self.finalBufferHash = finalBufferHash
        self.finalBufferSize = finalBufferSize
        self.buffer = buffer
    }
}

public struct ProgramConfigAccount: Sendable, Equatable, Codable {
    public let authority: String
    public let multisigCreationFee: String
    public let treasury: String
    public let reserved: [UInt8]

    public init(
        authority: String,
        multisigCreationFee: String,
        treasury: String,
        reserved: [UInt8]
    ) {
        self.authority = authority
        self.multisigCreationFee = multisigCreationFee
        self.treasury = treasury
        self.reserved = reserved
    }
}

/// Discriminated union of all nine Squads v4 on-chain accounts.
public enum StoredAccount: Sendable, Equatable {
    case multisig(MultisigAccount)
    case proposal(ProposalAccount)
    case vaultTransaction(VaultTransactionAccount)
    case configTransaction(ConfigTransactionAccount)
    case spendingLimit(SpendingLimitAccount)
    case batch(BatchAccount)
    case vaultBatchTransaction(VaultBatchTransactionAccount)
    case transactionBuffer(TransactionBufferAccount)
    case programConfig(ProgramConfigAccount)

    public var kind: SquadsAccountKind {
        switch self {
        case .multisig: return .multisig
        case .proposal: return .proposal
        case .vaultTransaction: return .vaultTransaction
        case .configTransaction: return .configTransaction
        case .spendingLimit: return .spendingLimit
        case .batch: return .batch
        case .vaultBatchTransaction: return .vaultBatchTransaction
        case .transactionBuffer: return .transactionBuffer
        case .programConfig: return .programConfig
        }
    }

    public func toJSONValue() throws -> JSONValue {
        let encoder = JSONEncoder()
        let data: Data
        switch self {
        case .multisig(let value): data = try encoder.encode(value)
        case .proposal(let value): data = try encoder.encode(value)
        case .vaultTransaction(let value): data = try encoder.encode(value)
        case .configTransaction(let value): data = try encoder.encode(value)
        case .spendingLimit(let value): data = try encoder.encode(value)
        case .batch(let value): data = try encoder.encode(value)
        case .vaultBatchTransaction(let value): data = try encoder.encode(value)
        case .transactionBuffer(let value): data = try encoder.encode(value)
        case .programConfig(let value): data = try encoder.encode(value)
        }
        return try StrictJSON.parse(data)
    }
}
