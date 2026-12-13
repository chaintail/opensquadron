import Foundation

public enum VaultProposalError: Error, LocalizedError, Equatable, Sendable {
    case amount, balance, member, vault, recipient, mint, tokenAccount
    case recipientCount, repeatedRecipient
    case changed, expired, simulation, fee, rent, importedTransfer

    public var errorDescription: String? {
        switch self {
        case .amount: return "Use a positive amount within this asset’s decimal precision."
        case .balance: return "The transfer exceeds the available balance."
        case .member: return "This wallet cannot propose in this squadron."
        case .vault: return "The selected vault could not be verified."
        case .recipient: return "Choose a different wallet or vault address."
        case .recipientCount: return "Choose up to \(VaultPaymentRequest.maximum) recipients."
        case .repeatedRecipient: return "That address appears twice. Combine the amounts in one payment."
        case .mint: return "The mint, token program or token extensions could not be verified."
        case .tokenAccount: return "Use an active associated token account for this mint and owner."
        case .changed: return "Account details changed. Refresh and review the proposal again."
        case .expired: return "The blockhash expired or could not be verified. Start a new review."
        case .simulation: return "The simulated changes did not match the proposal."
        case .fee: return "The wallet balance or the network fee could not be verified."
        case .rent: return "Leave enough SOL for the account reserve."
        case .importedTransfer: return "Use Send for a verified transfer. Mixed or custom transfers are unsupported."
        }
    }
}

/// Exact user input and formatting. A decimal place beyond the mint precision is
/// an error even when it is a trailing zero. No exponent, grouping, rounding or sign.
public enum VaultTransferAmount {
    public static func parse(_ text: String, decimals: UInt8) throws -> UInt64 {
        guard (1...276).contains(text.utf8.count) else { throw VaultProposalError.amount }
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard (1...2).contains(parts.count), !parts[0].isEmpty,
              parts[0].count == 1 || parts[0].first != "0",
              parts.allSatisfy({ !$0.isEmpty && $0.utf8.allSatisfy { (48...57).contains($0) } })
        else { throw VaultProposalError.amount }
        let fraction = parts.count == 2 ? String(parts[1]) : ""
        guard fraction.count <= Int(decimals) else { throw VaultProposalError.amount }
        let digits = String(parts[0]) + fraction + String(repeating: "0", count: Int(decimals) - fraction.count)
        guard let value = UInt64(digits), value > 0 else { throw VaultProposalError.amount }
        return value
    }

    public static func format(_ raw: UInt64, decimals: UInt8) -> String {
        // Every UInt8 is a valid decimal count for DecodeBytes.
        (try? DecodeBytes.formatRawAmount(raw, decimals: Int(decimals))) ?? "—"
    }
}

public struct VaultTransferBalance: Equatable, Sendable {
    public let multisig: String
    public let vaultIndex: UInt8
    public let vault: String
    public let mint: String
    public let decimals: UInt8
    public let tokenProgram: String?
    public let source: String
    public let raw: UInt64
    public let vaultLamports: UInt64
    public let reserveLamports: UInt64
    let mintState: Data?

    public var available: UInt64 {
        tokenProgram == nil ? raw - min(raw, reserveLamports) : raw
    }

    public var availableText: String { VaultTransferAmount.format(available, decimals: decimals) }
}

public struct VaultTransferRequest: Equatable, Sendable {
    public let balance: VaultTransferBalance
    public let creator: String
    public let recipient: String
    public let amount: String
    public let memo: String?

    public init(
        balance: VaultTransferBalance, creator: String, recipient: String, amount: String, memo: String? = nil
    ) {
        self.balance = balance
        self.creator = creator
        self.recipient = recipient
        self.amount = amount
        self.memo = memo
    }
}

public struct VerifiedVaultTransfer: Sendable, Equatable {
    public let request: VaultTransferRequest
    public let raw: UInt64
    public let destination: String
    public let createsTokenAccount: Bool
    public let recipientExists: Bool
    public let recipientOnCurve: Bool
    public let accountRentLamports: UInt64

    public var remaining: UInt64 { request.balance.raw - raw }
    public var amountText: String { VaultTransferAmount.format(raw, decimals: request.balance.decimals) }
}

/// The only supported SPL layouts are the base mint and initialized accounts,
/// plus Token-2022's ImmutableOwner account extension. Transfer hooks, fees, native
/// wrapped accounts and other extensions require their own audited balance rules.
enum VaultTransferPlanner {
    static let programs = [DecodePrograms.token, DecodePrograms.token2022]

    static func associated(owner: String, mint: String, program: String) throws -> String {
        try SquadsPda.findProgramAddress(
            seeds: [Base58.decodePublicKey(owner), Base58.decodePublicKey(program), Base58.decodePublicKey(mint)],
            programId: DecodePrograms.associatedToken
        ).address
    }

    static func lamports(_ account: RpcAccountInfo?) throws -> UInt64 {
        guard let account else { return 0 }
        guard let value = UInt64(account.lamports), String(value) == account.lamports
        else { throw VaultProposalError.simulation }
        return value
    }

    static func system(_ account: RpcAccountInfo?) -> Bool {
        guard let account else { return true }
        return account.owner == DecodePrograms.system && !account.executable && account.dataB64.isEmpty
    }

    private static func validOption(_ data: Data, _ offset: Int) -> Bool {
        data[offset] <= 1 && data[(offset + 1)..<(offset + 4)].allSatisfy { $0 == 0 }
    }

    static func tokens(_ account: RpcAccountInfo?, program: String, mint: String, owner: String) throws -> UInt64 {
        guard let account, !account.executable, account.owner == program, programs.contains(program)
        else { throw VaultProposalError.tokenAccount }
        let data = try account.decodedData()
        let immutable = program == DecodePrograms.token2022 && data.count == 170 &&
            data.suffix(5).elementsEqual([2, 7, 0, 0, 0])
        guard data.count == 165 || immutable, data[108] == 1,
              validOption(data, 72), validOption(data, 109), data[109] == 0, validOption(data, 129),
              try data.prefix(32) == Base58.decodePublicKey(mint),
              try data[32..<64] == Base58.decodePublicKey(owner)
        else { throw VaultProposalError.tokenAccount }
        return data[64..<72].reversed().reduce(0) { $0 << 8 | UInt64($1) }
    }

    static func mintPrecision(_ info: RpcAccountInfo) throws -> (decimals: UInt8, state: Data) {
        guard programs.contains(info.owner), !info.executable else { throw VaultProposalError.mint }
        var bytes = try info.decodedData()
        guard bytes.count == 82, bytes[45] == 1, validOption(bytes, 0), validOption(bytes, 46)
        else { throw VaultProposalError.mint }
        // Circulating supply changes cannot change the token's precision or authority.
        bytes.replaceSubrange(36..<44, with: Data(repeating: 0, count: 8))
        return (bytes[44], bytes)
    }

    static func balance(
        multisig: String, index: UInt8, mint: String, accounts: [String: RpcAccountInfo], reserve: UInt64
    ) throws -> VaultTransferBalance {
        let vault = try SquadsPda.vault(multisig: multisig, index: index).address
        guard system(accounts[vault]) else { throw VaultProposalError.vault }
        let sol = try lamports(accounts[vault])
        var source = vault
        var raw = sol
        var decimals: UInt8 = 9
        var program: String?
        var state: Data?
        if mint != "SOL" {
            guard let info = accounts[mint] else { throw VaultProposalError.mint }
            let precision = try mintPrecision(info)
            decimals = precision.decimals
            state = precision.state
            program = info.owner
            source = try associated(owner: vault, mint: mint, program: info.owner)
            raw = try tokens(accounts[source], program: info.owner, mint: mint, owner: vault)
        }
        return VaultTransferBalance(
            multisig: multisig, vaultIndex: index, vault: vault, mint: mint, decimals: decimals, tokenProgram: program,
            source: source, raw: raw, vaultLamports: sol, reserveLamports: reserve, mintState: state
        )
    }

    static func plan(
        _ input: VaultTransferRequest, accounts: [String: RpcAccountInfo], reserve: UInt64
    ) throws -> (VaultProposalRequest, VerifiedVaultTransfer) {
        let selected = input.balance
        let current = try balance(
            multisig: selected.multisig, index: selected.vaultIndex, mint: selected.mint,
            accounts: accounts, reserve: reserve
        )
        guard current == selected else { throw VaultProposalError.changed }
        let raw = try VaultTransferAmount.parse(input.amount, decimals: current.decimals)
        guard raw <= current.available else { throw VaultProposalError.balance }
        let recipient = input.recipient
        try Base58.decodePublicKey(recipient)
        let invalid = [current.multisig, current.vault, current.mint, current.source, SquadsPda.programId,
                       DecodePrograms.system, DecodePrograms.associatedToken, DecodePrograms.computeBudget] + programs
        guard !invalid.contains(recipient), system(accounts[recipient]) else { throw VaultProposalError.recipient }
        var destination = recipient
        var creates = false
        var instructions: [ResolvedInstruction] = []
        func key(_ address: String, writable: Bool = false, signer: Bool = false) -> ResolvedAccountMeta {
            ResolvedAccountMeta(pubkey: address, isSigner: signer, isWritable: writable)
        }
        let vault = key(current.vault, writable: true, signer: true)
        var little = raw.littleEndian
        let bytes = withUnsafeBytes(of: &little) { Data($0) }
        if let program = current.tokenProgram {
            let mint = current.mint
            destination = try associated(owner: recipient, mint: mint, program: program)
            if let account = accounts[destination] {
                let count = try tokens(account, program: program, mint: mint, owner: recipient)
                guard count <= UInt64.max - raw else { throw VaultProposalError.balance }
            } else {
                creates = true
                instructions.append(ResolvedInstruction(
                    programId: DecodePrograms.associatedToken,
                    accounts: [vault, key(destination, writable: true), key(recipient), key(mint),
                               key(DecodePrograms.system), key(program)],
                    dataHex: "01"
                ))
            }
            instructions.append(ResolvedInstruction(
                programId: program,
                accounts: [key(current.source, writable: true), key(mint), key(destination, writable: true),
                           key(current.vault, signer: true)],
                dataHex: ByteCodec.hexEncode(Data([12]) + bytes + Data([current.decimals]))
            ))
        } else {
            let previous = try lamports(accounts[recipient])
            guard previous <= UInt64.max - raw else { throw VaultProposalError.balance }
            guard previous + raw >= reserve else { throw VaultProposalError.rent }
            instructions.append(ResolvedInstruction(
                programId: DecodePrograms.system, accounts: [vault, key(recipient, writable: true)],
                dataHex: ByteCodec.hexEncode(Data([2, 0, 0, 0]) + bytes)
            ))
        }
        let request = VaultProposalRequest(
            multisig: current.multisig, creator: input.creator, vaultIndex: current.vaultIndex,
            instructions: instructions, memo: input.memo
        )
        let transfer = VerifiedVaultTransfer(
            request: input, raw: raw, destination: destination, createsTokenAccount: creates,
            recipientExists: accounts[recipient] != nil, recipientOnCurve: try SquadsPda.isOnCurve(address: recipient),
            accountRentLamports: 0
        )
        return (request, transfer)
    }
}
