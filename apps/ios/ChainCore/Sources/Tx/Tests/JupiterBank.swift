@testable import ChainCore
import ChainCoreTestSupport
import Foundation

/// Pinned oracle data, artificial treasury and request accounts. No send,
/// wallet or network fallback is available to the fixture.
actor JupiterBank: RpcTransport {
    enum Fault: CaseIterable {
        case none, scanUnavailable, scanDisagreement, waiting, pending, occupied, insufficient
        case changedBalance, mismatch, wrongMint, network, upgrade, expired, fork, height, failed
        case hiddenReferral, wrongLimit, wrongPosition, wrongEscrow, overdraft, wrongTokenDebit, wrongFee
    }
    typealias E = SwapExample
    let examples: JupiterExamples
    let order: JupiterRequest
    let built: BuiltVaultProposal
    let target: JupiterTarget
    let position: Data
    let squad, active, approved, transaction: Data
    let programs: [String: String]
    let newDestination: Bool
    private var fault = Fault.none
    private var action: StoredJupiterAction?
    private var invalidVote = false
    private var simulations: [String] = []
    private var unknown = 0

    init(opening: Bool, newDestination: Bool = false) throws {
        let recordings = try JupiterExamples.load()
        examples = recordings
        self.newDestination = newDestination
        guard let sample = recordings.close.first(where: { $0.record.symbol == "SOL" && $0.record.side == .short }),
              let index = UInt64(E.index) else { throw JupiterPositionError.terms }
        let destination = try JupiterTarget(multisig: E.squad, vaultIndex: 0, closing: opening ? nil : sample.record)
        target = destination
        let terms = try JupiterTerms(market: destination.market, rows: recordings.accounts, at: recordings.at)
        let raw = try ByteCodec.decodeCanonicalBase64(sample.data)
        position = raw
        let economics: JupiterEconomics
        if opening {
            economics = try terms.hedge(held: 20_000_000_000, ratio: 50, leverageSteps: 4)
        } else {
            let account = try JupiterHoldingState(recordings.account(sample), owner: E.vault, market: destination.market)
            economics = try terms.projection(account)
        }
        let ticket = try JupiterRequest(
            market: destination.market, vault: E.vault, index: index, entering: opening,
            size: economics.size, margin: economics.margin, limit: terms.limit(opening: opening, bps: opening ? 50 : 100)
        )
        order = ticket
        let inner = VaultProposalRequest(multisig: E.squad, creator: E.creator, vaultIndex: 0, instructions: [ticket.instruction])
        built = try VaultProposalBuilder.build(inner, transactionIndex: E.index, blockhash: E.hash)
        let rows = try StrictJSON.parse(VectorLoader().data("squads/accounts.json"))["cases"]?.arrayValue ?? []
        func data(_ name: String) throws -> Data {
            guard let hex = rows.first(where: { $0["name"] == .string(name) })?["input"]?["dataHex"]?.stringValue
            else { throw JupiterPositionError.account }
            return try ByteCodec.hexDecode(hex)
        }
        squad = try data("multisig_rent_none")
        active = try data("proposal_active")
        approved = try data("proposal_approved")
        let message = try StoredMessageCodec.compile(
            vault: E.vault, blockhash: DecodePrograms.system, instructions: [ticket.instruction]
        )
        transaction = try data("vault_transaction_transfer_no_lookup").prefix(87) + ByteCodec.hexDecode(message.storedBorshHex)
        var pairs = [String: String]()
        for path in [JupiterPerpsDecoder.programId, JupiterMarket.doves] {
            pairs[path] = try SquadsPda.findProgramAddress(
                seeds: [Base58.decodePublicKey(path)], programId: DecodePrograms.bpfUpgradeableLoader
            ).address
        }
        programs = pairs
    }

    nonisolated func composer(delay: Int64 = 0) throws -> JupiterProposalComposer {
        let rpc = try SolanaRpcClient(
            endpoint: "https://rpc.alpha.example", verificationEndpoint: "https://rpc.beta.test", transport: self
        )
        let now = examples.at + delay
        return JupiterProposalComposer(rpc: rpc, clock: { now })
    }

    func change(_ value: Fault) { fault = value }
    func useStored(_ value: StoredJupiterAction, badReceipt: Bool = false) {
        action = value
        invalidVote = badReceipt
    }
    func counts() -> (Int, Int, Int) { (simulations.count, Set(simulations).count, unknown) }

    private func rent(_ size: Int) -> UInt64 { UInt64(size + 128) * 6_960 }
    private func info(_ lamports: UInt64, _ data: Data = Data(), _ owner: String = DecodePrograms.system,
                      executable: Bool = false) -> JSONValue {
        .object([
            "lamports": .uint64(lamports), "owner": .string(owner), "executable": .bool(executable),
            "data": .array([.string(data.base64EncodedString()), .string("base64")])
        ])
    }

    private func token(_ owner: String, _ amount: UInt64) throws -> JSONValue {
        var data = Data(repeating: 0, count: 165)
        data.replaceSubrange(0..<32, with: try Base58.decodePublicKey(order.market.mint))
        data.replaceSubrange(32..<64, with: try Base58.decodePublicKey(owner))
        data.replaceSubrange(64..<72, with: JupiterRequest.little(amount))
        data[108] = 1
        return info(rent(165), data, DecodePrograms.token)
    }

    private func account(_ key: String, secondary: Bool) throws -> JSONValue {
        switch key {
        case E.squad:
            var bytes = squad
            if fault != .pending && action == nil { bytes[78] = 0 }
            return info(9_000_000, bytes, SquadsPda.programId)
        case E.creator: return info(50_000_000)
        case E.vault: return info(fault == .changedBalance ? 20_000_000_001 : 20_000_000_000)
        case E.tx where fault == .pending || action != nil:
            return info(rent(transaction.count), transaction, SquadsPda.programId)
        case E.proposal where action != nil:
            let data = action == .approve ? active : approved
            return info(rent(data.count), data, SquadsPda.programId)
        case order.position:
            if order.entering && fault != .occupied { return .null }
            return info(rent(216), position, JupiterPerpsDecoder.programId)
        case order.tokenAccount:
            if newDestination { return .null }
            if fault == .insufficient { return try token(E.vault, 1) }
            return try token(E.vault, secondary && fault == .mismatch ? 2_000_000_001 : 2_000_000_000)
        case order.market.mint:
            var bytes = Data(repeating: 0, count: 82)
            bytes[44] = fault == .wrongMint ? 9 : 6
            bytes[45] = 1
            return info(rent(82), bytes, DecodePrograms.token)
        case DecodePrograms.system: return info(1, Data(), "NativeLoader1111111111111111111111111111111", executable: true)
        case DecodePrograms.token, DecodePrograms.associatedToken:
            return info(1, Data([1]), "BPFLoader2111111111111111111111111111111111", executable: true)
        default:
            if let row = examples.rows[key] {
                return try info(2_400_000, ByteCodec.decodeCanonicalBase64(row.dataB64), row.owner)
            }
            if let address = programs[key] {
                let data = try Data([2, 0, 0, 0]) + Base58.decodePublicKey(address)
                return info(1, data, DecodePrograms.bpfUpgradeableLoader, executable: true)
            }
            if programs.values.contains(key) {
                var data = Data(repeating: 0, count: 45)
                data[0] = 3
                data[4] = fault == .upgrade ? 8 : 7
                return info(1, data, DecodePrograms.bpfUpgradeableLoader)
            }
            return .null
        }
    }

    private func ticket(_ secondary: Bool) throws -> JSONValue {
        var data = Data(repeating: 0, count: 312)
        data.replaceSubrange(0..<8, with: [12,38,250,199,46,154,32,216])
        let keys = [E.vault, JupiterPerpsDecoder.pool, order.market.custody, order.position, order.market.mint]
        for (i, key) in keys.enumerated() {
            let offset = 8 + i * 32
            data.replaceSubrange(offset..<(offset + 32), with: try Base58.decodePublicKey(key))
        }
        let time = UInt64(examples.at / 1_000) - (secondary ? 1 : 0)
        let end = order.entering ? 217 : 218
        let fields = [(168, time), (184, order.size), (192, order.margin), (204, order.limit), (end + 1, order.index)]
        for (offset, value) in fields {
            data.replaceSubrange(offset..<(offset + 8), with: JupiterRequest.little(value))
        }
        data[200] = order.entering ? 1 : 2
        data[202] = 2
        data[203] = 1
        if !order.entering { data[216] = 1; data[217] = 1 }
        data[end + 9] = order.request.bump
        if fault == .hiddenReferral { data[end + 10] = 1 }
        if secondary && fault == .wrongLimit { data[204] ^= 1 }
        return info(rent(312), data, JupiterPerpsDecoder.programId)
    }

    private func after(_ key: String, secondary: Bool) throws -> JSONValue {
        switch key {
        case E.creator where action != nil: return info(50_000_000 - 5_000)
        case E.proposal where action != nil:
            var record = action == .approve ? active : approved
            let balance = rent(record.count)
            if !invalidVote || !secondary {
                if action == .approve {
                    record[58] = 1
                    record.insert(contentsOf: try Base58.decodePublicKey(E.creator), at: 62)
                } else { record[48] = 5 }
            }
            return info(balance, record, SquadsPda.programId)
        case E.creator: return info(50_000_000 - rent(transaction.count) - rent(active.count) - 5_000)
        case E.squad: return info(9_000_000, squad, SquadsPda.programId)
        case E.proposal: return info(rent(active.count), active, SquadsPda.programId)
        case E.tx: return info(rent(transaction.count), transaction, SquadsPda.programId)
        case E.vault:
            let cost = rent(312) + rent(165) + (newDestination ? rent(165) : 0) + (order.entering ? rent(216) : 0)
            return info(20_000_000_000 - cost - (fault == .overdraft ? 1 : 0))
        case order.position:
            var bytes = position
            if order.entering {
                bytes = Data(position.prefix(210)) + Data(repeating: 0, count: 6)
                bytes.resetBytes(in: 136..<152)
                bytes.resetBytes(in: 153..<209)
            }
            if secondary && fault == .wrongPosition { bytes[161] ^= 1 }
            return info(rent(216), bytes, JupiterPerpsDecoder.programId)
        case order.tokenAccount:
            let left: UInt64 = newDestination ? 0 : 2_000_000_000 - order.margin
            return try token(E.vault, left + (fault == .wrongTokenDebit ? 1 : 0))
        case order.escrow: return try token(fault == .wrongEscrow ? E.vault : order.request.address, order.margin)
        case order.request.address: return try ticket(secondary)
        default: throw JupiterPositionError.account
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
            return context(.bool(params.first?.stringValue == E.hash && fault != .expired && !(fault == .fork && secondary)))
        case "getGenesisHash":
            return reply(.string(secondary && fault == .network ? "other" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(1_200), "blockHeight": .int(fault == .height ? 1_152 : 1_000),
                "epoch": .int(0), "slotIndex": .int(1_200), "slotsInEpoch": .int(432_000)
            ]))
        case "getLatestBlockhash": return context(.object(["blockhash": .string(E.hash), "lastValidBlockHeight": .int(1_150)]))
        case "getFeeForMessage": return context(.int(secondary && fault == .wrongFee ? 5_001 : 5_000))
        case "getMinimumBalanceForRentExemption":
            guard let size = params.first?.numberLexeme.flatMap(Int.init) else { throw VaultProposalError.rent }
            return reply(.uint64(rent(size)))
        case "getProgramAccounts":
            guard params.last?["withContext"] == .bool(true), let count = params.last?["filters"]?.arrayValue?.count,
                  fault != .scanUnavailable || !secondary else { throw JupiterPositionError.discovery }
            if params.first?.stringValue == SquadsPda.programId && count == 2 {
                guard fault == .pending || action != nil else { return context(.array([])) }
                let proposal = action == .approve ? active : approved
                return context(.array([.object([
                    "pubkey": .string(E.proposal), "account": info(rent(proposal.count), proposal, SquadsPda.programId)
                ])]))
            }
            guard params.first?.stringValue == JupiterPerpsDecoder.programId, count == 3 else {
                throw JupiterPositionError.discovery
            }
            guard fault == .waiting || (fault == .scanDisagreement && secondary) else { return context(.array([])) }
            return try context(.array([.object([
                "pubkey": .string(order.request.address), "account": ticket(false)
            ])]))
        case "getMultipleAccounts":
            guard let keys = params.first?.arrayValue?.compactMap(\.stringValue), keys.count <= 10 else {
                throw JupiterPositionError.account
            }
            if keys.contains(where: { programs.values.contains($0) }) {
                guard params.last?["dataSlice"]?["length"] == .int(45) else { throw JupiterPositionError.account }
            }
            return try context(.array(keys.map { try account($0, secondary: secondary) }))
        case "simulateTransaction":
            guard let wire = params.first?.stringValue, let config = params.last,
                  config["sigVerify"] == .bool(false), config["replaceRecentBlockhash"] == .bool(false) else {
                throw JupiterPositionError.simulation
            }
            let keys = config["accounts"]?["addresses"]?.arrayValue?.compactMap(\.stringValue) ?? []
            if action == .execute && !secondary && keys.isEmpty {
                return context(.object(["err": .null, "logs": .array([]), "accounts": .null]))
            }
            let outer = wire == built.transaction.wireB64
            if action != nil {
                guard !outer, keys == order.effectKeys || keys == [E.creator, E.proposal] else {
                    throw JupiterPositionError.simulation
                }
            } else if outer ? keys != [E.creator, E.tx, E.proposal, E.squad]
                            : (wire != built.simulation.wireB64 || keys != order.effectKeys) {
                throw JupiterPositionError.simulation
            }
            simulations.append("\(secondary) \(outer)")
            let rows = try keys.map { try after($0, secondary: secondary) }
            return context(.object([
                "err": secondary && fault == .failed ? .string("failed") : .null,
                "logs": .array([]), "accounts": .array(rows)
            ]))
        default:
            unknown += 1
            throw JupiterPositionError.account
        }
    }
}
