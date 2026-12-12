@testable import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

enum SwapExample {
    static let squad = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    static let creator = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"
    static let vault = "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE"
    static let tx = "GMKDDMKJFLbyrQnnjDJMZk9CWzP7irnFgqn9UsfyoCy"
    static let proposal = "9LqPDYrsm5v7S4mwhw4YdzmHMdgN8KZcDfi1n9pMeanw"
    static let hash = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA"
    static let index = "9007199254740993"

    static func input(reverse: Bool = false) throws -> SwapInput {
        try SwapInput(
            multisig: squad, vaultIndex: 0, sell: reverse ? .sol : .usdc, buy: reverse ? .usdc : .sol,
            amount: reverse ? "0.01" : "2", slippageBps: 50
        )
    }

    static func quote(_ wire: String = SwapWire.direct, started: Date = Date()) throws -> SwapQuote {
        try JupiterBuildClient.parse(
            Data(wire.utf8), input: input(reverse: wire == SwapWire.reverse), started: started, initiated: .now
        )
    }

    static func tables(_ quote: SwapQuote) -> [LookupTableAccount] {
        var seen = Set([vault])
        let keys = quote.swap.instructions.flatMap(\.accounts).map(\.pubkey).filter { seen.insert($0).inserted }
        return quote.lookupTables.enumerated().map { i, address in
            let addresses = keys.enumerated().filter { $0.offset % quote.lookupTables.count == i }.map(\.element)
            return LookupTableAccount(
                address: address, authority: nil, deactivationSlot: String(UInt64.max),
                lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: addresses
            )
        }
    }

    static func build(_ quote: SwapQuote) throws -> BuiltVaultProposal {
        let request = VaultProposalRequest(
            multisig: squad, creator: creator, vaultIndex: 0, instructions: quote.swap.instructions
        )
        return try VaultProposalBuilder.build(
            request, transactionIndex: index, blockhash: hash, swap: quote.swap, tables: tables(quote)
        )
    }

    static func edited(_ mutate: (inout [String: JSONValue]) throws -> Void) throws -> String {
        var body = try XCTUnwrap(StrictJSON.parse(SwapWire.direct).objectValue)
        try mutate(&body)
        return StrictJSON.stringify(.object(body))
    }
}

private typealias Example = SwapExample

final class SwapProposalTests: XCTestCase {
    func testBothDirectionsAndSharedRouteMatchIndependentSDKBytes() throws {
        for (source, outer, inner) in [
            (SwapWire.direct, SwapWire.directOuter, SwapWire.directInner),
            (SwapWire.reverse, SwapWire.reverseOuter, SwapWire.reverseInner),
            (SwapWire.shared, SwapWire.sharedOuter, SwapWire.sharedInner)
        ] {
            let quote = try Example.quote(source)
            let built = try Example.build(quote)
            XCTAssertEqual(built.transaction.wireB64, outer)
            XCTAssertEqual(built.simulation.wireB64, inner)
            XCTAssertEqual(built.transaction.requiredSigners, [Example.creator])
            XCTAssertEqual(built.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
            XCTAssertEqual(built.message.addressTableLookups.count, quote.lookupTables.count)
            XCTAssertEqual(built.decoded, try quote.swap.decoded)
            XCTAssertThrowsError(try VaultProposalBuilder.build(
                built.request, transactionIndex: Example.index, blockhash: Example.hash
            ))
        }
    }

    func testUntrustedQuoteCannotReplaceUserInputOrInjectActions() throws {
        for (key, value) in [
            ("transactionVersion", JSONValue.int(1)), ("swapMode", .string("ExactOut")),
            ("inputMint", .string(SwapAsset.usdt.mint)), ("outputMint", .string(SwapAsset.usdc.mint)),
            ("inAmount", .string("02000000")), ("outAmount", .string("0")),
            ("otherAmountThreshold", .string("1")), ("slippageBps", .int(100)),
            ("platformFee", .object([:])), ("tipInstruction", .object([:])),
            ("otherInstructions", .array([.object([:])])), ("swapTransaction", .string("untrusted")),
            ("unexpectedInstruction", .object([:])), ("routePlan", .array([])),
            ("blockhashWithMetadata", .object(["fetchedAt": .object([
                "secs_since_epoch": .int(1), "nanos_since_epoch": .int(0)
            ])])), ("priceImpactPct", .string("Infinity"))
        ] {
            let wire = try Example.edited { $0[key] = value }
            XCTAssertThrowsError(try Example.quote(wire), key)
        }
        let duplicate = SwapWire.direct.replacingOccurrences(of: "\"swapMode\":", with: "\"swapMode\":\"ExactIn\",\"swapMode\":")
        XCTAssertThrowsError(try Example.quote(duplicate))
        let malformed = try Example.edited { body in
            var swap = try XCTUnwrap(body["swapInstruction"]?.objectValue)
            var bytes = try ByteCodec.decodeCanonicalBase64(XCTUnwrap(swap["data"]?.stringValue))
            bytes[8] ^= 1
            swap["data"] = .string(bytes.base64EncodedString())
            body["swapInstruction"] = .object(swap)
        }
        XCTAssertThrowsError(try Example.quote(malformed))
    }

    func testQuoteExpirySlotRangeUserPrecisionAndProtectedOutput() throws {
        let quote = try Example.quote()
        XCTAssertFalse(quote.isFresh(at: quote.started.addingTimeInterval(30)))
        XCTAssertFalse(quote.isFresh(at: quote.started.addingTimeInterval(-1)))
        XCTAssertThrowsError(try Example.quote(started: Date().addingTimeInterval(-31)))
        let old = try Example.quote(Example.edited { $0["contextSlot"] = .int(1) })
        XCTAssertThrowsError(try old.check(slot: 100))
        for amount in ["2.0000001", "0", "01", "-1", "1e2", "18446744073709551616"] {
            XCTAssertThrowsError(try SwapInput(
                multisig: Example.squad, vaultIndex: 0, sell: .usdc, buy: .sol, amount: amount, slippageBps: 50
            ))
        }
        XCTAssertThrowsError(try SwapInput(
            multisig: Example.squad, vaultIndex: 0, sell: .sol, buy: .wrapped, amount: "1", slippageBps: 50
        ))
        XCTAssertNoThrow(try quote.swap.checkPrice(quote.swap.minimum))
        XCTAssertThrowsError(try quote.swap.checkPrice(quote.swap.minimum - 1))
        XCTAssertThrowsError(try quote.swap.checkPrice(quote.swap.quoted * 10))
    }

    func testOrdinaryReviewSimulatesBothStagesOnBothSourcesBeforeAndAfterWallet() async throws {
        let bank = try SwapBank()
        let composer = try bank.composer()
        let funds = try await composer.funds(multisig: Example.squad, index: 0, sell: .usdc, buy: .sol)
        XCTAssertEqual(funds.sellBalance, 8_000_000)
        XCTAssertEqual(funds.amount(percent: 25), 2_000_000)
        let quote = try await composer.client.quote(Example.input())
        let reviewed = try await composer.prepare(.init(quote: quote, creator: Example.creator))
        XCTAssertEqual(reviewed.proposal.transaction.wireB64, SwapWire.directOuter)
        XCTAssertEqual(reviewed.effects.received, quote.swap.quoted)
        XCTAssertEqual(reviewed.effects.remaining, 6_000_000)
        XCTAssertEqual(reviewed.effects.retainedRent, 0)
        XCTAssertEqual(reviewed.effects.minimumNativeAfter, funds.native + quote.swap.minimum)
        XCTAssertEqual(reviewed.proposal.feeLamports, 5_000)
        try await composer.revalidate(reviewed)
        try await composer.revalidate(reviewed)
        let counts = await bank.counts()
        XCTAssertEqual(counts.0, 3)
        XCTAssertEqual(counts.1, 12)
        XCTAssertEqual(counts.2, 0)
        do {
            _ = try await composer.vaultComposer.prepare(reviewed.proposal.built.request)
            XCTFail("Unverified app import was accepted")
        } catch {}
    }

    func testSourceProgramAuthorityALTPriceAndSimulationChangesBlockSubmission() async throws {
        let bank = try SwapBank()
        let composer = try bank.composer()
        let request = try SwapRequest(quote: Example.quote(), creator: Example.creator)
        let reviewed = try await composer.prepare(request)
        for fault in SwapBank.Fault.allCases where fault != .none {
            await bank.change(fault)
            do {
                try await composer.revalidate(reviewed)
                XCTFail("Accepted \(fault)")
            } catch {}
        }
        await bank.change(.none)
        try await composer.revalidate(reviewed)
        let counts = await bank.counts()
        XCTAssertEqual(counts.2, 0)
    }

    func testStoredApprovalAndExecutionHaveSeparateSimulationsAndFreshChecks() async throws {
        for action in [StoredSwapAction.approve, .execute] {
            let bank = try SwapBank()
            await bank.setAction(action)
            let composer = try bank.composer()
            let state = try await ApproverFlow.loadVerifiedProposal(
                rpc: composer.rpc, multisig: Example.squad, transactionIndex: Example.index
            )
            let hash = try await composer.rpc.readVerifiedLatestBlockhash(commitment: .confirmed)
            let review = try await composer.prepareStored(state, member: Example.creator, action: action, hash: hash)
            XCTAssertEqual(review.action, action)
            XCTAssertEqual(review.transaction.requiredSigners, [Example.creator])
            XCTAssertNotEqual(review.transaction.wireB64, SwapWire.directOuter)
            try await composer.revalidateStored(review, state: state)
            await bank.change(.changedSource)
            do {
                try await composer.revalidateStored(review, state: state)
                XCTFail("A changed account reached \(action)")
            } catch {}
            let counts = await bank.counts()
            XCTAssertEqual(counts.2, 0)
        }
    }
}
