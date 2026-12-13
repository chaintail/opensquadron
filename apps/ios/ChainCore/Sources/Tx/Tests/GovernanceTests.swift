@testable import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

private enum Policy {
    static let squad = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    static let creator = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"
    static let other = "HagoJu8inM3Wyxfti6bHDyNqVMo28L2Y3JWHgGTmJdJz"
    static let tx = "GMKDDMKJFLbyrQnnjDJMZk9CWzP7irnFgqn9UsfyoCy"
    static let proposal = "9LqPDYrsm5v7S4mwhw4YdzmHMdgN8KZcDfi1n9pMeanw"
    static let hash = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA"
    static let mint = "BQFy66vkDSfd7ZHGVHP7WqvPTgNPvaLHqbeuAABwxaAK"
    static let limit = "6o236GfdaRQC5U4nTv4zYaVhFZyjyiAGoM4fSNTDQyq6"
    static let index = "9007199254740993"
    static let digest = "7e3fa43434fe44116ff6e01c56a1bbc32b2817e60a782849af059bf2d2770b0d"
}

/// Program scans and ordinary account reads are separate data sources. The server
/// projection isn't needed, and a scan cannot prove the identity of its own rows.
private actor PolicyRPC: RpcTransport {
    enum Fault {
        case none, wrongBump, changedMint, oneDisabled, bothDisabled, scansDisagree, empty
        case wrongStoredAction, feeMismatch, wrongCreator, priorVote, occupied, expired, badClock, changedGroup
    }

    private var fault: Fault = .none
    private let data: [String: Data]
    private var period: UInt8 = 3
    private var now: Int64 = 1_702_592_000
    private var simulations = Set<String>()

    init() throws {
        let rows = try StrictJSON.parse(VectorLoader().data("squads/accounts.json"))["cases"]?.arrayValue ?? []
        data = try Dictionary(uniqueKeysWithValues: rows.map { row in
            guard let name = row["name"]?.stringValue, let hex = row["input"]?["dataHex"]?.stringValue else {
                throw VaultProposalError.changed
            }
            return (name, try ByteCodec.hexDecode(hex))
        })
    }

    func update(_ fault: Fault) { self.fault = fault }
    func set(period: UInt8, now: Int64) { self.period = period; self.now = now }
    func coverage() -> Int { simulations.count }

    nonisolated func client() throws -> SolanaRpcClient {
        try SolanaRpcClient(endpoint: "https://alpha.test", verificationEndpoint: "https://beta.example", transport: self)
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let json = try StrictJSON.parse(body)
        let params = json["params"]?.arrayValue ?? []
        let second = endpoint.host == "beta.example"
        func reply(_ value: JSONValue) -> Data {
            StrictJSON.encodeData(.object(["jsonrpc": .string("2.0"), "id": json["id"] ?? .null, "result": value]))
        }
        func context(_ value: JSONValue) -> Data {
            reply(.object(["context": .object(["slot": .int(1_200)]), "value": value]))
        }
        func rent(_ count: Int) -> UInt64 { UInt64(count + 128) * 6_960 }
        func account(_ units: UInt64, _ data: Data = Data(), _ owner: String = DecodePrograms.system) -> JSONValue {
            .object([
                "lamports": .uint64(units), "owner": .string(owner), "executable": .bool(false),
                "data": .array([.string(data.base64EncodedString()), .string("base64")])
            ])
        }
        guard var group = data["multisig_rent_none"], var limit = data["spending_limit_\(period)"],
              var stored = data["config_SetTimeLock_3"], let proposal = data[fault == .priorVote ? "proposal_approved" : "proposal_active"]
        else { throw VaultProposalError.changed }
        if fault == .wrongBump { limit[130] ^= 1 }
        let budget = account(4_000_000, limit, SquadsPda.programId)
        let wallet: UInt64 = 20_000_000
        switch json["method"]?.stringValue {
        case "getProgramAccounts":
            let filters = params.last?["filters"]?.arrayValue
            guard params.first == .string(SquadsPda.programId), params.last?["withContext"] == .bool(true),
                  let filters, filters.count == 2, filters[0]["memcmp"]?["offset"] == .int(0),
                  filters[0]["memcmp"]?["bytes"] == .string(Base58.encode(Data(limit.prefix(8)))),
                  filters[1]["memcmp"]?["offset"] == .int(8), filters[1]["memcmp"]?["bytes"] == .string(Policy.squad)
            else { throw VaultProposalError.simulation }
            if fault == .bothDisabled || (second && fault == .oneDisabled) { throw VaultProposalError.changed }
            if fault == .empty || (second && fault == .scansDisagree) { return context(.array([])) }
            return context(.array([.object(["pubkey": .string(Policy.limit), "account": budget])]))
        case "getMultipleAccounts":
            group[78] = 0
            if fault == .changedGroup { group[72] = 1 }
            var mint = Data(repeating: 0, count: 82)
            mint[44] = fault == .changedMint && second ? 3 : 6
            mint[45] = 1
            var stamp = (now + (second && fault == .badClock ? 151 : 0)).littleEndian
            var clock = Data(repeating: 0, count: 32)
            clock[0] = 176
            clock[1] = 4
            withUnsafeBytes(of: &stamp) { clock.append(contentsOf: $0) }
            let rows = (params.first?.arrayValue ?? []).map { key -> JSONValue in
                switch key.stringValue {
                case Policy.squad: return account(9_000_000, group, SquadsPda.programId)
                case Policy.limit: return budget
                case Policy.mint: return account(2_000_000, mint, DecodePrograms.token)
                case ClockAgreement.clockSysvar: return account(1, clock, ClockAgreement.sysvarOwner)
                case Policy.creator: return account(wallet)
                case Policy.tx where fault == .occupied: return account(1)
                default: return .null
                }
            }
            return context(.array(rows))
        case "getGenesisHash":
            return reply(.string("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getLatestBlockhash":
            return context(.object(["blockhash": .string(Policy.hash), "lastValidBlockHeight": .int(1_150)]))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(1_200), "blockHeight": .int(fault == .expired ? 1_151 : 1_000),
                "epoch": .int(0), "slotIndex": .int(1_200), "slotsInEpoch": .int(432_000)
            ]))
        case "getFeeForMessage": return context(.int(fault == .feeMismatch && second ? 5_001 : 5_000))
        case "getMinimumBalanceForRentExemption":
            guard let count = params.first?.numberLexeme.flatMap(Int.init) else { throw VaultProposalError.rent }
            return reply(.uint64(rent(count)))
        case "simulateTransaction":
            guard let bytes = Data(base64Encoded: params.first?.stringValue ?? ""), ByteCodec.sha256Hex(bytes) == Policy.digest,
                  params.last?["sigVerify"] == .bool(false), params.last?["replaceRecentBlockhash"] == .bool(false),
                  params.last?["accounts"]?["addresses"] == .array([Policy.creator, Policy.tx, Policy.proposal, Policy.squad].map(JSONValue.string))
            else { throw VaultProposalError.simulation }
            simulations.insert(endpoint.absoluteString)
            if fault == .wrongStoredAction { stored = data["config_ChangeThreshold_2"] ?? Data() }
            if fault == .wrongCreator { stored[40] ^= 1 }
            let cost = rent(stored.count) + rent(proposal.count) + 5_000
            return context(.object(["err": .null, "logs": .array([]), "accounts": .array([
                account(wallet - cost), account(rent(stored.count), stored, SquadsPda.programId),
                account(rent(proposal.count), proposal, SquadsPda.programId), account(9_000_000, group, SquadsPda.programId)
            ])]))
        default: throw RpcError.protocolViolation("Unexpected method during configuration review")
        }
    }
}

final class GovernanceTests: XCTestCase {
    func testLimitDiscoveredWithoutServerHintsVerifiedPrecisionAndRawU64() async throws {
        let transport = try PolicyRPC()
        let group = try await GovernanceReader(rpc: transport.client()).read(multisig: Policy.squad)
        XCTAssertEqual(group.discovery, .complete)
        XCTAssertEqual(group.voters, 2)
        XCTAssertTrue(group.canPropose(creator: Policy.creator))
        XCTAssertFalse(group.canPropose(creator: Policy.other))
        let limit = try XCTUnwrap(group.limits.first)
        XCTAssertEqual(limit.id, Policy.limit)
        XCTAssertEqual(limit.mint, Policy.mint)
        XCTAssertEqual(limit.tokenProgram, DecodePrograms.token)
        XCTAssertEqual(limit.display(limit.cap), "18446744073709.551615")
        XCTAssertEqual(limit.display(limit.remaining), "9007199254.740993")
        XCTAssertEqual(limit.account.members, [Policy.other])
        XCTAssertEqual(limit.account.vaultIndex, 255)
    }

    func testRollingPeriodsUseStrictBoundaryAndOneTimeNeverRefills() async throws {
        let transport = try PolicyRPC()
        let reader = try GovernanceReader(rpc: transport.client())
        for (index, seconds) in [0, 86_400, 604_800, 2_592_000].enumerated() {
            let boundary = Int64(1_700_000_000 + seconds)
            for shift: Int64 in [0, 1] {
                await transport.set(period: UInt8(index), now: boundary + shift)
                let read = try await reader.read(multisig: Policy.squad)
                let limit = try XCTUnwrap(read.limits.first)
                XCTAssertEqual(limit.resetAfter, index == 0 ? nil : boundary)
                XCTAssertEqual(limit.refillsOnNextUse, index != 0 && shift > 0)
                XCTAssertEqual(limit.effectiveRemaining, index != 0 && shift > 0 ? limit.cap : limit.remaining)
            }
        }
        await transport.update(.badClock)
        let state = try await reader.read(multisig: Policy.squad)
        XCTAssertNil(try XCTUnwrap(state.limits.first).effectiveRemaining)
    }

    func testTwoScansRequiredAndHintsCanOnlyRecoverIndividuallyVerifiedLimits() async throws {
        let transport = try PolicyRPC()
        let reader = try GovernanceReader(rpc: transport.client())
        for (fault, verdict): (PolicyRPC.Fault, LimitDiscovery) in [
            (.oneDisabled, .partial), (.bothDisabled, .unavailable), (.scansDisagree, .inconsistent), (.empty, .inconsistent)
        ] {
            await transport.update(fault)
            let group = try await reader.read(multisig: Policy.squad, hints: [Policy.limit, Policy.limit, "bogus"])
            XCTAssertEqual(group.discovery, verdict)
            XCTAssertEqual(group.limits.count, 1)
            XCTAssertThrowsError(try ConfigProposalRequest(
                governance: group, creator: Policy.creator, change: .removeMember(Policy.other, threshold: 1)
            ))
        }
        await transport.update(.bothDisabled)
        let missing = try await reader.read(multisig: Policy.squad)
        XCTAssertTrue(missing.limits.isEmpty)
        XCTAssertEqual(missing.discovery, .unavailable)
        await transport.update(.empty)
        let empty = try await reader.read(multisig: Policy.squad)
        XCTAssertTrue(empty.limits.isEmpty)
        XCTAssertEqual(empty.discovery, .complete)
    }

    func testInvalidPDAAndDisagreeingMintFailClosed() async throws {
        let transport = try PolicyRPC()
        let reader = try GovernanceReader(rpc: transport.client())
        await transport.update(.wrongBump)
        let bad = try await reader.read(multisig: Policy.squad)
        XCTAssertTrue(bad.limits.isEmpty)
        XCTAssertEqual(bad.discovery, .inconsistent)
        await transport.update(.changedMint)
        let recovered = try await reader.read(multisig: Policy.squad)
        let limit = try XCTUnwrap(recovered.limits.first)
        XCTAssertNil(limit.decimals)
        XCTAssertEqual(limit.display(limit.cap), "18446744073709551615 raw units")
    }

    func testMemberDepartureRevokesIndependentAuthorityAndBlocksLockout() async throws {
        let transport = try PolicyRPC()
        let group = try await GovernanceReader(rpc: transport.client()).read(multisig: Policy.squad)
        func request(_ change: GovernanceChange) throws -> ConfigProposalRequest {
            try ConfigProposalRequest(governance: group, creator: Policy.creator, change: change)
        }
        let removal = try request(.removeMember(Policy.other, threshold: 1))
        XCTAssertEqual(removal.actions, [
            .removeSpendingLimit(spendingLimit: Policy.limit), .changeThreshold(newThreshold: 1),
            .removeMember(oldMember: Policy.other)
        ])
        let preview = try ConfigDecoder.describeConfigActions(
            removal.actions.map(ConfigDecoder.configActionFromChain), snapshot: group.snapshot()
        )
        XCTAssertFalse(preview.contains { $0.after.contains("action fails") || $0.after.contains("still names") })
        XCTAssertEqual(removal.affectedLimits.map(\.id), [Policy.limit])
        for change: GovernanceChange in [
            .removeMember(Policy.creator, threshold: 1), .removeMember(Policy.other, threshold: 2),
            .removeMember(Policy.mint, threshold: 1), .addMember(group.account.members[0]),
            .changeThreshold(0), .changeThreshold(2), .changeThreshold(3), .setTimeLock(0),
            .setTimeLock(7_776_001), .removeLimit(Policy.squad), .setRentCollector(nil)
        ] { XCTAssertThrowsError(try request(change)) }
        XCTAssertNoThrow(try request(.setTimeLock(7_776_000)))
        XCTAssertNoThrow(try request(.removeLimit(Policy.limit)))
        XCTAssertThrowsError(try ConfigProposalRequest(governance: group, creator: Policy.other, change: .changeThreshold(1)))
    }

    func testNewLimitExactAmountDuplicateAndOutsiderProtection() async throws {
        let transport = try PolicyRPC()
        let rpc = try transport.client()
        let group = try await GovernanceReader(rpc: rpc).read(multisig: Policy.squad)
        let balance = try await VaultProposalComposer(rpc: rpc).balance(multisig: Policy.squad, vaultIndex: 0, mint: "SOL")
        func make(_ people: [String], _ payees: [String], _ amount: String = "0.000000001") throws -> ConfigProposalRequest {
            let terms = try NewSpendingLimit(balance: balance, amount: amount, period: .day, members: people, destinations: payees)
            return try ConfigProposalRequest(governance: group, creator: Policy.creator, change: .addLimit(terms))
        }
        let request = try make([Policy.creator], [])
        guard case .addSpendingLimit(_, 0, let mint, "1", 1, let users, let recipients) = request.actions.first
        else { return XCTFail("Expected an exact one-lamport daily allowance") }
        XCTAssertEqual(mint, DecodePrograms.system)
        XCTAssertEqual(users, [Policy.creator])
        XCTAssertTrue(recipients.isEmpty)
        XCTAssertThrowsError(try make([], []))
        XCTAssertThrowsError(try make([Policy.creator, Policy.creator], []))
        XCTAssertThrowsError(try make([Policy.squad], []))
        XCTAssertThrowsError(try make([Policy.creator], [balance.vault]))
        XCTAssertThrowsError(try make([Policy.creator], [Policy.creator, Policy.creator]))
        XCTAssertThrowsError(try make([Policy.creator], [], "0.0000000001"))
    }

    func testConfigBytesMatchIndependentSDKAndNoVoteOccurs() async throws {
        let transport = try PolicyRPC()
        let rpc = try transport.client()
        let group = try await GovernanceReader(rpc: rpc).read(multisig: Policy.squad)
        let composer = ConfigProposalComposer(rpc: rpc)
        let request = try ConfigProposalRequest(governance: group, creator: Policy.creator, change: .setTimeLock(86_400))
        let proposal = try await composer.prepare(request)
        XCTAssertEqual(proposal.transactionIndex, Policy.index)
        XCTAssertEqual(proposal.transactionAddress, Policy.tx)
        XCTAssertEqual(proposal.proposalAddress, Policy.proposal)
        XCTAssertEqual(proposal.transaction.requiredSigners, [Policy.creator])
        XCTAssertEqual(proposal.transaction.squadsInstructions, ["config_transaction_create", "proposal_create"])
        XCTAssertEqual(proposal.decoded.actions.count, 1)
        XCTAssertEqual(ByteCodec.sha256Hex(try ByteCodec.hexDecode(proposal.transaction.wireHex)), Policy.digest)
        XCTAssertEqual(proposal.feeLamports, 5_000)
        XCTAssertGreaterThan(proposal.walletCostLamports, proposal.feeLamports)
        let observed = await transport.coverage()
        XCTAssertEqual(observed, 2)
        try await composer.revalidate(proposal)
        for fault: PolicyRPC.Fault in [.feeMismatch, .wrongStoredAction, .wrongCreator, .priorVote, .occupied, .expired, .changedGroup] {
            await transport.update(fault)
            do {
                try await composer.revalidate(proposal)
                XCTFail("Accepted \(fault)")
            } catch {}
        }
    }
}
