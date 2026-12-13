@testable import ChainCore
import Foundation

extension PaymentWire {
    func request(_ balance: VaultTransferBalance, member: String? = nil) throws -> VaultPaymentRequest {
        try VaultPaymentRequest(recipients.indices.map { index in
            VaultTransferRequest(
                balance: balance, creator: member ?? creator, recipient: recipients[index],
                amount: amounts[index], memo: memo
            )
        })
    }

    func balance(_ initial: [String: RpcAccountInfo]) throws -> VaultTransferBalance {
        try VaultTransferPlanner.balance(
            multisig: multisig, index: index, mint: mint, accounts: initial, reserve: reserve
        )
    }
}

/// An unsigned, offline transport. Outer post-state comes from SDK Borsh
/// accounts. The inner deltas are fixed independently of the Swift planner.
actor VaultPaymentBank: RpcTransport {
    enum Fault: CaseIterable {
        case secondIncrease, secondAuthority, payerInsteadOfSecond, wrongDebit, missingRent
        case secondProviderOnly, mintDecimals, ownerNowAssigned, newAccountExists, network, expired
        case vaultDrift, oldAuxiliary
    }

    let wire: PaymentWire
    private let initial: [String: RpcAccountInfo]
    private let stored: Data
    private let amounts: [UInt64]
    private let transaction: String
    private let proposal: String
    private var fault: Fault?
    private var simulations = Set<String>()
    private var proposed = false
    private(set) var batches: [[String]] = []

    init(_ wire: PaymentWire) throws {
        self.wire = wire
        var initial = try wire.initial()
        let member = ProposedPaymentBytes.creator
        initial[member] = wire.info(member, lamports: 50_000_000)
        self.initial = initial
        if wire.mint == "SOL" {
            stored = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.sol)
            amounts = [1, 2_001_000_000]
        } else if wire.create.count == 4 {
            stored = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.four)
            amounts = [1_000_000, 2_000_000, 3_000_000, 4_000_000]
        } else {
            stored = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.spl)
            amounts = [100_000_000, 1]
        }
        transaction = try SquadsPda.transaction(multisig: wire.multisig, index: wire.transactionIndex).address
        proposal = try SquadsPda.proposal(multisig: wire.multisig, index: wire.transactionIndex).address
    }

    func change(_ fault: Fault?) { self.fault = fault }
    func recordProposal() { proposed = true }
    func coverage() -> Int { simulations.count }

    nonisolated func client() throws -> SolanaRpcClient {
        try SolanaRpcClient(endpoint: "https://alpha.example", verificationEndpoint: "https://beta.test", transport: self)
    }

    nonisolated func composer() throws -> VaultProposalComposer {
        VaultProposalComposer(rpc: try client())
    }

    private func effects(secondary: Bool) throws -> [String: RpcAccountInfo] {
        let total = amounts.reduce(UInt64(0), +)
        let debit = total + (fault == .wrongDebit ? 1 : 0)
        let native = wire.mint == "SOL"
        let rent = fault == .missingRent ? 0 : UInt64(wire.create.filter { $0 }.count) * wire.tokenRent
        let lamports = UInt64(10_000_000_000) - (native ? debit : rent)
        var rows = [wire.vault: wire.info(wire.vault, lamports: lamports)]
        if !native {
            rows[wire.source] = try wire.token(wire.source, owner: wire.vault, count: 500_000_000 - debit)
        }
        for i in wire.destinations.indices {
            let address = wire.destinations[i]
            let change = i == 1 && (fault == .secondIncrease || secondary && fault == .secondProviderOnly)
            let amount = amounts[i] + (change ? 1 : 0)
            if native {
                rows[address] = wire.info(address, lamports: wire.reserve + amount)
            } else {
                let owner = i == 1 && fault == .secondAuthority ? wire.creator : wire.recipients[i]
                let previous: UInt64 = wire.create[i] ? 0 : 5_000_000
                rows[address] = try wire.token(address, owner: owner, count: previous + amount)
            }
        }
        if fault == .payerInsteadOfSecond { rows[wire.destinations[1]] = nil }
        return rows
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let request = try StrictJSON.parse(body)
        let params = request["params"]?.arrayValue ?? []
        let secondary = endpoint.host == "beta.test"
        let member = ProposedPaymentBytes.creator
        func reply(_ result: JSONValue) -> Data {
            StrictJSON.encodeData(.object([
                "jsonrpc": .string("2.0"), "id": request["id"] ?? .null, "result": result
            ]), sortedKeys: false)
        }
        func context(_ value: JSONValue, slot: Int = 1_200) -> Data {
            reply(.object(["context": .object(["slot": .int(slot)]), "value": value]))
        }
        func rent(_ size: Int) -> UInt64 { UInt64(size + 128) * 6_960 }
        func record(_ bytes: Data, amount: UInt64) -> JSONValue {
            .object([
                "lamports": .uint64(amount), "executable": .bool(false), "owner": .string(SquadsPda.programId),
                "data": .array([.string(bytes.base64EncodedString()), .string("base64")])
            ])
        }
        func account(_ info: RpcAccountInfo?) -> JSONValue {
            guard let info else { return .null }
            return .object([
                "lamports": .number(info.lamports), "executable": .bool(info.executable), "owner": .string(info.owner),
                "data": .array([.string(info.dataB64), .string("base64")])
            ])
        }

        switch request["method"]?.stringValue {
        case "getGenesisHash":
            return reply(.string(secondary && fault == .network ? "other" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(1_200), "blockHeight": .int(fault == .expired ? 1_160 : 1_000),
                "epoch": .int(0), "slotIndex": .int(1_200), "slotsInEpoch": .int(432_000)
            ]))
        case "getLatestBlockhash":
            return context(.object(["blockhash": .string(wire.blockhash), "lastValidBlockHeight": .int(1_150)]))
        case "getFeeForMessage": return context(.int(5_000))
        case "getMinimumBalanceForRentExemption":
            guard let size = params.first?.numberLexeme.flatMap(Int.init) else { throw VaultProposalError.rent }
            return reply(.uint64(rent(size)))
        case "getMultipleAccounts":
            let keys = params.first?.arrayValue?.compactMap(\.stringValue) ?? []
            guard keys.count <= 10 else { throw RpcError.invalidArgument("Exceeded the ten-address limit") }
            batches.append(keys)
            let squad = try ByteCodec.decodeCanonicalBase64(proposed ? ProposedPaymentBytes.after : ProposedPaymentBytes.before)
            let active = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.proposal)
            var accounts = initial
            // The vault and source intentionally occur in both batches.
            // Only the spending batch includes the mint.
            let spending = keys.contains(wire.mint)
            if fault == .vaultDrift, !spending {
                accounts[wire.vault] = wire.info(wire.vault, lamports: 10_000_000_001)
            }
            if fault == .ownerNowAssigned {
                accounts[wire.recipients[1]] = wire.info(wire.recipients[1], lamports: wire.reserve, data: Data([1]))
            }
            if wire.mint != "SOL", fault == .newAccountExists {
                let key = wire.destinations[0]
                accounts[key] = try wire.token(key, owner: wire.recipients[0], count: 1)
            }
            if fault == .mintDecimals, let mint = initial[wire.mint] {
                var bytes = try mint.decodedData()
                bytes[44] = 9
                accounts[wire.mint] = wire.info(wire.mint, lamports: 2_000_000, data: bytes)
            }
            let later = fault == .oldAuxiliary && spending
            return context(.array((params.first?.arrayValue ?? []).map { key in
                guard let address = key.stringValue else { return .null }
                if address == wire.multisig { return record(squad, amount: 9_000_000) }
                if proposed && address == transaction { return record(stored, amount: rent(stored.count)) }
                if proposed && address == proposal { return record(active, amount: rent(active.count)) }
                return account(accounts[address])
            }), slot: later ? 1_205 : 1_200)
        case "simulateTransaction":
            guard let options = params.last, options["sigVerify"] == .bool(false),
                  options["replaceRecentBlockhash"] == .bool(false),
                  let keys = options["accounts"]?["addresses"]?.arrayValue?.compactMap(\.stringValue),
                  let payload = params.first?.stringValue else { throw VaultProposalError.simulation }
            let outer = keys.contains(transaction)
            simulations.insert((secondary ? "b" : "a") + (outer ? "outer" : "inner"))
            let rows: [JSONValue]
            if outer {
                var expected = try ByteCodec.decodeCanonicalBase64(wire.proposalOnly)
                let old = try Base58.decodePublicKey(wire.creator)
                guard let range = expected.range(of: old) else { throw VaultProposalError.member }
                expected.replaceSubrange(range, with: try Base58.decodePublicKey(member))
                guard payload == expected.base64EncodedString(), keys == [member, transaction, proposal, wire.multisig]
                else { throw VaultProposalError.simulation }
                let proposed = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.proposal)
                let squad = try ByteCodec.decodeCanonicalBase64(ProposedPaymentBytes.after)
                let cost = rent(stored.count) + rent(proposed.count) + 5_000
                rows = [
                    account(wire.info(member, lamports: 50_000_000 - cost)),
                    record(stored, amount: rent(stored.count)), record(proposed, amount: rent(proposed.count)),
                    record(squad, amount: 9_000_000)
                ]
            } else {
                let balances = try effects(secondary: secondary)
                rows = keys.map { account(balances[$0]) }
            }
            return context(.object(["err": .null, "logs": .array([]), "accounts": .array(rows)]))
        default: throw RpcError.protocolViolation("Unexpected payment RPC")
        }
    }
}
