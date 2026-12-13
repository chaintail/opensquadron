@testable import ChainCore
import Foundation

/// Four public SDK vectors. No wallet and no network forwarding.
actor SitePaymentBank: RpcTransport {
    typealias W = SitePaymentsWire
    enum Fault: CaseIterable {
        case secondaryTable, newTail, unseenTable, changedTable, deactivated, missingTokenAuthority
        case secondaryCredit, duplicateDropped, sourceDebit, changedOwner, changedMint, missingRent
        case noSimulation, alteredData, expired, wrongNetwork, memberChanged
    }
    private let mixed: Bool
    private let reference = PaymentWire.spl
    private var fault: Fault?
    private var extensionStart: UInt8 = 0
    private var simulations = Set<String>()

    init(mixed: Bool = false) { self.mixed = mixed }

    func fail(_ fault: Fault?, extensionStart: UInt8 = 0) {
        self.fault = fault
        self.extensionStart = extensionStart
    }

    func coverage() -> Int { simulations.count }

    nonisolated func client() throws -> SolanaRpcClient {
        try SolanaRpcClient(endpoint: "https://alpha.example", verificationEndpoint: "https://beta.test", transport: self)
    }

    private func ledger(after: Bool, secondary: Bool) throws -> [String: RpcAccountInfo] {
        let creator = ProposedPaymentBytes.creator
        let wire = reference
        let keys = mixed ? W.mixedAccounts : W.solAccounts
        let owners = mixed ? W.mixedOwners : W.solAccounts
        let raw = (mixed ? W.mixedRaw : W.solRaw).compactMap(UInt64.init)
        let rentCount = mixed && fault != .missingRent ? 2 : 0
        let debit = (mixed ? raw[0] : raw.reduce(0,+)) + UInt64(rentCount) * wire.tokenRent
        let balance: UInt64 = after ? 10_000_000_000 - debit - (fault == .sourceDebit ? 1 : 0) : 10_000_000_000
        var rows = [W.vault: wire.info(W.vault, lamports: balance), creator: wire.info(creator, lamports: 50_000_000)]
        for owner in Set(owners) { rows[owner] = wire.info(owner, lamports: wire.reserve) }
        if mixed {
            var mint = Data(repeating: 0, count: 82)
            mint[44] = fault == .changedMint ? 8 : 6
            mint[45] = 1
            rows[wire.mint] = wire.info(wire.mint, lamports: 2_000_000, data: mint)
            if fault != .missingTokenAuthority {
                rows[W.mixedSource] = try wire.token(W.mixedSource, owner: W.vault, count: after ? 495_999_999 : 500_000_000)
            }
        }
        if after {
            var credit = [String: UInt64]()
            for (index, key) in keys.enumerated() {
                if index == 3 && fault == .duplicateDropped { continue }
                credit[key, default: 0] += raw[index]
                if index == 1 && secondary && fault == .secondaryCredit { credit[key, default: 0] += 1 }
                let amount = credit[key] ?? 0
                if mixed && index > 0 {
                    let owner = fault == .changedOwner ? creator : owners[index]
                    rows[key] = try wire.token(key, owner: owner, count: amount)
                    if fault == .alteredData, var bytes = try rows[key]?.decodedData() {
                        bytes[129] = 1
                        rows[key] = wire.info(key, lamports: wire.tokenRent, data: bytes)
                    }
                } else { rows[key] = wire.info(key, lamports: wire.reserve + amount) }
            }
        }
        return rows
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let input = try StrictJSON.parse(body)
        let params = input["params"]?.arrayValue ?? []
        let secondary = endpoint.host == "beta.test"
        let member = ProposedPaymentBytes.creator
        let wire = reference
        let slot = (fault == .newTail && !secondary) ? 4001 : 4000
        func reply(_ result: JSONValue) -> Data {
            StrictJSON.encodeData(.object([
                "jsonrpc": .string("2.0"), "id": input["id"] ?? .null, "result": result
            ]), sortedKeys: false)
        }
        func context(_ value: JSONValue) -> Data {
            reply(.object(["context": .object(["slot": .int(slot)]), "value": value]))
        }
        func rent(_ size: Int) -> UInt64 { UInt64(size + 128) * 6_960 }
        func record(_ data: Data, _ amount: UInt64, _ owner: String = SquadsPda.programId) -> JSONValue {
            .object([
                "lamports": .uint64(amount), "executable": .bool(false), "owner": .string(owner),
                "data": .array([.string(data.base64EncodedString()), .string("base64")])
            ])
        }
        func account(_ info: RpcAccountInfo?) throws -> JSONValue {
            guard let info else { return .null }
            return try record(info.decodedData(), VaultTransferPlanner.lamports(info), info.owner)
        }
        switch input["method"]?.stringValue {
        case "getGenesisHash":
            return reply(.string(secondary && fault == .wrongNetwork ? "other" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(slot), "blockHeight": .int(1_000), "epoch": .int(0),
                "slotIndex": .int(slot), "slotsInEpoch": .int(432_000)
            ]))
        case "getLatestBlockhash":
            return context(.object(["blockhash": .string(wire.blockhash), "lastValidBlockHeight": .int(1_150)]))
        case "isBlockhashValid": return context(.bool(!secondary || fault != .expired))
        case "getFeeForMessage": return context(.int(5_000))
        case "getMinimumBalanceForRentExemption":
            guard let size = params.first?.numberLexeme.flatMap(Int.init) else { throw VaultProposalError.rent }
            return reply(.uint64(rent(size)))
        case "getMultipleAccounts":
            let keys = params.first?.arrayValue?.compactMap(\.stringValue) ?? []
            guard keys.count <= 10 else { throw RpcError.invalidArgument("Exceeded ten-address limit") }
            var squad = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.before)
            if fault == .memberChanged { squad[squad.count - 1] = 0 }
            let rows = try ledger(after: false, secondary: secondary)
            return try context(.array(keys.map { key in
                if key == W.multisig { return record(squad, 9_000_000) }
                if let index = W.tableKeys.firstIndex(of: key) {
                    var data = try ByteCodec.decodeCanonicalBase64(W.tableData[index])
                    if fault == .newTail || fault == .unseenTable {
                        data[12] = fault == .newTail ? 0xa0 : 0xa1
                        if extensionStart == 255 {
                            data[20] = UInt8((data.count - 56) / 32)
                            data.append(try Base58.decodePublicKey(wire.blockhash))
                        } else { data[20] = extensionStart }
                    }
                    if fault == .secondaryTable && secondary || fault == .changedTable { data[56] ^= 1 }
                    if fault == .deactivated { data[4] = 0 }
                    return record(data, 9_000_000, W.tableProgram)
                }
                return try account(rows[key])
            }))
        case "simulateTransaction":
            guard let options = params.last, options["sigVerify"] == .bool(false),
                  options["replaceRecentBlockhash"] == .bool(false),
                  let keys = options["accounts"]?["addresses"]?.arrayValue?.compactMap(\.stringValue),
                  let packet = params.first?.stringValue, !(fault == .noSimulation && secondary)
            else { throw VaultProposalError.simulation }
            let tx = try SquadsPda.transaction(multisig: W.multisig, index: "1").address
            let proposal = try SquadsPda.proposal(multisig: W.multisig, index: "1").address
            let outer = keys.contains(tx)
            simulations.insert((secondary ? "b" : "a") + (outer ? "outer" : "inner"))
            var output: [JSONValue]
            if outer {
                guard packet == (mixed ? W.mixedOuter : W.solOuter), keys == [member, tx, proposal, W.multisig]
                else { throw VaultProposalError.simulation }
                let active = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.proposal)
                let stored = try ByteCodec.decodeCanonicalBase64(mixed ? W.mixedStored : W.solStored)
                let squad = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.after)
                let cost = rent(stored.count) + rent(active.count) + 5_000
                output = [
                    try account(wire.info(member, lamports: 50_000_000 - cost)),
                    record(stored, rent(stored.count)), record(active, rent(active.count)), record(squad, 9_000_000)
                ]
            } else {
                let rows = try ledger(after: true, secondary: secondary)
                output = try keys.map { try account(rows[$0]) }
            }
            return context(.object(["err": .null, "logs": .array([]), "accounts": .array(output)]))
        default: throw RpcError.protocolViolation("Unexpected site RPC")
        }
    }
}
