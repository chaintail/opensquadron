@testable import ChainCore
import ChainCoreTestSupport
import Foundation

/// A closed, unsigned transport. The values are public synthetic account layouts,
/// not wallet keys. Unknown RPC methods fail, including all send attempts.
actor SwapBank: RpcTransport, SwapBuildTransport {
    enum Fault: CaseIterable {
        case none, changedSource, mismatch, delegate, wrongDecimals, wrongMintOwner, badProgram, upgrade, badPool
        case badTable, freshRoute, lowOutput, alteredSource, unexpectedProgram, occupied, stale, failedSimulation, network
        case thinPool
    }
    private typealias E = SwapExample
    private var action: StoredSwapAction?
    private var fault = Fault.none
    private var quotes = 0, simulations = 0, writes = 0
    enum SiteFault { case none, expired, deactivated, extending, wrongOwner, tableMismatch }
    private var siteFault = SiteFault.none
    private let quote: SwapQuote
    private let built: BuiltVaultProposal
    private let squad: Data
    private let transaction: Data
    private let active: Data
    private let approved: Data
    private let table: LookupTableAccount
    private let programs: [String: String]

    init() throws {
        let quote = try E.quote()
        self.quote = quote
        built = try E.build(quote)
        let tables = E.tables(quote)
        guard let first = tables.first else { throw SwapError.route }
        table = first
        let rows = try StrictJSON.parse(VectorLoader().data("squads/accounts.json"))["cases"]?.arrayValue ?? []
        func bytes(_ name: String) throws -> Data {
            guard let hex = rows.first(where: { $0["name"] == .string(name) })?["input"]?["dataHex"]?.stringValue
            else { throw SwapError.account }
            return try ByteCodec.hexDecode(hex)
        }
        squad = try bytes("multisig_rent_none")
        active = try bytes("proposal_active")
        approved = try bytes("proposal_approved")
        let message = try StoredMessageCodec.compile(
            vault: E.vault, blockhash: DecodePrograms.system, instructions: quote.swap.instructions, lookupTables: tables
        )
        transaction = try bytes("vault_transaction_transfer_no_lookup").prefix(87) + ByteCodec.hexDecode(message.storedBorshHex)
        var programData: [String: String] = [:]
        for program in [SwapVenue.one.program, JupiterSwap.program] {
            programData[program] = try SquadsPda.findProgramAddress(
                seeds: [Base58.decodePublicKey(program)], programId: DecodePrograms.bpfUpgradeableLoader
            ).address
        }
        programs = programData
    }

    nonisolated func composer() throws -> SwapProposalComposer {
        let rpc = try SolanaRpcClient(
            endpoint: "https://rpc.alpha.example", verificationEndpoint: "https://rpc.beta.test", transport: self
        )
        return SwapProposalComposer(rpc: rpc, client: JupiterBuildClient(transport: self))
    }

    func setAction(_ value: StoredSwapAction) { action = value }
    func change(_ value: Fault) { fault = value }
    func website(_ value: SiteFault) { siteFault = value }
    func counts() -> (Int, Int, Int) { (quotes, simulations, writes) }

    func fetch(_ url: URL) async throws -> Data {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "https", parts.host == "api.jup.ag", parts.path == "/swap/v2/build",
              let fields = parts.queryItems, fields.contains(.init(name: "amount", value: "2000000")),
              fields.contains(.init(name: "taker", value: E.vault)),
              !fields.contains(where: { $0.value?.contains(E.creator) == true })
        else { throw SwapError.unsafe }
        quotes += 1
        return Data((fault == .freshRoute ? SwapWire.shared : SwapWire.direct).utf8)
    }

    private func rent(_ size: Int) -> UInt64 { UInt64(size + 128) * 6_960 }
    private func info(
        _ amount: UInt64, _ bytes: Data = Data(), _ owner: String = DecodePrograms.system, executable: Bool = false
    ) -> JSONValue {
        .object([
            "lamports": .uint64(amount), "owner": .string(owner), "executable": .bool(executable),
            "data": .array([.string(bytes.base64EncodedString()), .string("base64")])
        ])
    }

    private func token(_ key: String, _ owner: String, _ mint: String, _ amount: UInt64) throws -> JSONValue {
        var bytes = Data(repeating: 0, count: 165)
        bytes.replaceSubrange(0..<32, with: try Base58.decodePublicKey(mint))
        bytes.replaceSubrange(32..<64, with: try Base58.decodePublicKey(owner))
        func write(_ value: UInt64, _ start: Int) {
            for i in 0..<8 { bytes[start + i] = UInt8(truncatingIfNeeded: value >> (8 * i)) }
        }
        write(amount, 64)
        bytes[108] = 1
        if key == quote.swap.source && fault == .delegate { bytes[72] = 1 }
        if mint == SwapAsset.wrapped.tokenMint {
            bytes[109] = 1
            write(rent(165), 113)
            return info(rent(165) + amount, bytes, DecodePrograms.token)
        }
        return info(rent(165), bytes, DecodePrograms.token)
    }

    private func account(_ key: String, secondary: Bool) throws -> JSONValue {
        switch key {
        case E.squad:
            var data = squad
            if action == nil && fault != .stale { data[78] = 0 }
            return info(9_000_000, data, SquadsPda.programId)
        case E.creator: return info(50_000_000)
        case E.vault: return info(1_000_000_000)
        case E.tx:
            if action != nil { return info(rent(transaction.count), transaction, SquadsPda.programId) }
            return fault == .occupied ? info(1) : .null
        case E.proposal:
            guard let action else { return .null }
            let data = action == .approve ? active : approved
            return info(rent(data.count), data, SquadsPda.programId)
        case SwapAsset.usdc.mint, SwapAsset.wrapped.mint:
            var bytes = Data(repeating: 0, count: 82)
            bytes[44] = key == SwapAsset.usdc.mint ? (fault == .wrongDecimals ? 8 : 6) : 9
            bytes[45] = 1
            return info(rent(82), bytes, fault == .wrongMintOwner ? DecodePrograms.token2022 : DecodePrograms.token)
        case quote.swap.source:
            let altered = fault == .changedSource || (fault == .mismatch && secondary)
            return try token(key, E.vault, SwapAsset.usdc.mint, altered ? 8_000_001 : 8_000_000)
        case SwapVenue.one.pool:
            return info(1, Data([7]), fault == .badPool ? DecodePrograms.token : SwapVenue.one.program)
        case table.address:
            var bytes = Data(repeating: 0, count: 56)
            bytes[0] = 1
            bytes.replaceSubrange(4..<12, with: repeatElement(UInt8.max, count: 8))
            for value in table.addresses { bytes.append(try Base58.decodePublicKey(value)) }
            if fault == .badTable { bytes[56] ^= 1 }
            if siteFault == .deactivated { bytes[4] = 0 }
            if siteFault == .extending { bytes[12] = 0xb0; bytes[13] = 0x04 }
            if siteFault == .tableMismatch && secondary { bytes[56] ^= 1 }
            return info(4_000_000, bytes, siteFault == .wrongOwner ? DecodePrograms.system : LookupTables.programId)
        case DecodePrograms.system: return info(1, Data(), "NativeLoader1111111111111111111111111111111", executable: true)
        case DecodePrograms.token, DecodePrograms.associatedToken:
            return info(1, Data([1]), "BPFLoader2111111111111111111111111111111111", executable: true)
        default:
            if let address = programs[key] {
                let data = try Data([2, 0, 0, 0]) + Base58.decodePublicKey(address)
                return info(1, data, DecodePrograms.bpfUpgradeableLoader, executable: fault != .badProgram)
            }
            if programs.values.contains(key) {
                var bytes = Data(repeating: 0, count: 45)
                bytes[0] = 3
                bytes[4] = fault == .upgrade ? 8 : 7
                return info(1, bytes, DecodePrograms.bpfUpgradeableLoader)
            }
            if let proof = quote.swap.tokenAccounts[key], let owner = proof.owner {
                let thin = fault == .thinPool && proof.mint == quote.swap.buy.tokenMint
                return try token(key, owner, proof.mint, thin ? quote.swap.minimum - 1 : 900_000_000)
            }
            return .null
        }
    }

    private func simulated(_ key: String, outer: Bool) throws -> JSONValue {
        if outer {
            switch key {
            case E.creator: return info(50_000_000 - rent(transaction.count) - rent(active.count) - 5_000)
            case E.squad: return info(9_000_000, squad, SquadsPda.programId)
            case E.tx: return info(rent(transaction.count), transaction, SquadsPda.programId)
            case E.proposal: return info(rent(active.count), active, SquadsPda.programId)
            default: throw SwapError.unsafe
            }
        }
        switch key {
        case E.creator: return info(50_000_000 - 5_000)
        case E.proposal:
            var record = active
            record[58] = 1
            record.insert(contentsOf: try Base58.decodePublicKey(E.creator), at: 62)
            return info(rent(active.count), record, SquadsPda.programId)
        case E.vault: return info(1_000_000_000 + (fault == .lowOutput ? 1 : quote.swap.quoted))
        case quote.swap.source:
            return try token(key, E.vault, SwapAsset.usdc.mint, fault == .alteredSource ? 5_999_999 : 6_000_000)
        case quote.swap.destination: return .null
        default: throw SwapError.unsafe
        }
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let request = try StrictJSON.parse(body)
        let params = request["params"]?.arrayValue ?? []
        let secondary = endpoint.host == "rpc.beta.test"
        func reply(_ value: JSONValue) -> Data {
            StrictJSON.encodeData(.object(["jsonrpc": .string("2.0"), "id": request["id"] ?? .null, "result": value]))
        }
        func context(_ value: JSONValue) -> Data {
            reply(.object(["context": .object(["slot": .int(1_200)]), "value": value]))
        }
        switch request["method"]?.stringValue {
        case "isBlockhashValid":
            return context(.bool(params.first?.stringValue == E.hash && !(secondary && siteFault == .expired)))
        case "getGenesisHash":
            return reply(.string(secondary && fault == .network ? "other" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(1_200), "blockHeight": .int(1_000),
                "epoch": .int(0), "slotIndex": .int(1_200), "slotsInEpoch": .int(432_000)
            ]))
        case "getLatestBlockhash": return context(.object(["blockhash": .string(E.hash), "lastValidBlockHeight": .int(1_150)]))
        case "getFeeForMessage": return context(.int(5_000))
        case "getMinimumBalanceForRentExemption":
            guard let size = params.first?.numberLexeme.flatMap(Int.init) else { throw VaultProposalError.rent }
            return reply(.uint64(rent(size)))
        case "getMultipleAccounts":
            guard let keys = params.first?.arrayValue?.compactMap(\.stringValue) else { throw SwapError.account }
            if keys.contains(where: { programs.values.contains($0) }) {
                guard params.last?["dataSlice"]?["length"] == .int(45) else { throw SwapError.unsafe }
            }
            return try context(.array(keys.map { try account($0, secondary: secondary) }))
        case "simulateTransaction":
            simulations += 1
            let wire = params.first?.stringValue
            let outer = wire == built.transaction.wireB64
            guard action != nil || outer || wire == built.simulation.wireB64 else { throw SwapError.unsafe }
            let keys = params.last?["accounts"]?["addresses"]?.arrayValue?.compactMap(\.stringValue)
            let rows = try keys?.map { try simulated($0, outer: outer) }
            var programs = [JupiterSwap.program, SwapVenue.one.program]
            if fault == .unexpectedProgram { programs.append(DecodePrograms.stake) }
            return context(.object([
                "err": fault == .failedSimulation ? .string("failed") : .null,
                "logs": .array(programs.map { .string("Program \($0) invoke [2]") }),
                "accounts": rows.map(JSONValue.array) ?? .null
            ]))
        default:
            writes += 1
            throw SwapError.unsafe
        }
    }
}
