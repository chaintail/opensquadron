@testable import ChainCore
import Foundation
import XCTest

final class WebsiteTransactionTests: XCTestCase {
    private typealias E = SwapExample

    private func packet(_ wire: String = WebsiteWire.direct) throws -> WebsiteTransaction {
        try WebsiteTransaction(wire: ByteCodec.decodeCanonicalBase64(wire), vault: E.vault)
    }

    private func inspect(_ wire: String, _ composer: SwapProposalComposer) async throws -> WebsiteRequest {
        try await packet(wire).inspect(multisig: E.squad, vaultIndex: 0, creator: E.creator, rpc: composer.rpc)
    }

    func testSDKPacketGivesOneExactProposalAndRepeatsPairedChecksAtBothWalletBoundaries() async throws {
        let bank = try SwapBank()
        let composer = try bank.composer()
        let request = try await inspect(WebsiteWire.direct, composer)
        let before = await bank.counts()
        XCTAssertEqual(before.0, 0)
        XCTAssertEqual(before.1, 0)
        XCTAssertEqual(request.transaction.version, 0)
        XCTAssertEqual(request.transaction.message.addressTableLookups.count, 1)
        XCTAssertFalse(request.hasBudget)
        let quote = try E.quote()
        XCTAssertEqual(request.action, .swap(quote.swap))
        let review = try await request.prepare(rpc: composer.rpc, client: composer.client)
        XCTAssertEqual(review.request, request)
        XCTAssertEqual(review.proposal.transaction.wireB64, SwapWire.directOuter)
        XCTAssertEqual(review.proposal.transaction.requiredSigners, [E.creator])
        XCTAssertEqual(review.proposal.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
        XCTAssertEqual(review.swap?.request.quote.swap.minimum, quote.swap.minimum)
        try await review.revalidate(rpc: composer.rpc, client: composer.client)
        try await review.revalidate(rpc: composer.rpc, client: composer.client)
        let counts = await bank.counts()
        XCTAssertEqual(counts.0, 3)
        XCTAssertEqual(counts.1, 12)
        XCTAssertEqual(counts.2, 0)
    }

    func testSDKLegacyReverseAndMultiTableSiteEnvelopesResolveToIdenticalReviewedRoutes() throws {
        for (wire, source) in [(WebsiteWire.legacy, SwapWire.direct), (WebsiteWire.direct, SwapWire.direct),
                               (WebsiteWire.reverse, SwapWire.reverse), (WebsiteWire.shared, SwapWire.shared)] {
            let candidate = try packet(wire)
            let quote = try E.quote(source)
            let tables = candidate.version == nil ? [] : E.tables(quote)
            let (ix, keys) = try candidate.resolve(tables)
            XCTAssertEqual(try JupiterSwap.authenticate(ix, vault: E.vault, form: .stored), quote.swap)
            XCTAssertEqual(keys.filter(\.isSigner).map(\.pubkey), [E.vault])
            if !tables.isEmpty { XCTAssertThrowsError(try candidate.staticInstructions()) }
            if tables.count > 1 { XCTAssertThrowsError(try candidate.resolve(Array(tables.reversed()))) }
        }
    }

    func testAllTruncationsSignaturesAliasesAndUnexpectedAccountsAreRejected() throws {
        let wire = try ByteCodec.decodeCanonicalBase64(WebsiteWire.direct)
        for n in 0..<wire.count {
            XCTAssertThrowsError(try WebsiteTransaction(wire: wire.prefix(n), vault: E.vault), "length \(n)")
        }
        XCTAssertThrowsError(try WebsiteTransaction(wire: wire, vault: E.creator))
        for (i, value) in [(0, 2), (1, 1), (65, 129), (66, 2), (67, 1), (68, 0)] {
            var bad = wire
            bad[i] = UInt8(value)
            XCTAssertThrowsError(try WebsiteTransaction(wire: bad, vault: E.vault))
        }
        for invalid in [wire + Data([0]), Data([129, 0]) + wire.dropFirst(), Data(repeating: 0, count: 1_233)] {
            XCTAssertThrowsError(try WebsiteTransaction(wire: invalid, vault: E.vault))
        }
    }

    func testNoSilentBudgetRemovalHiddenInstructionsOrWritableEscalation() async throws {
        let bank = try SwapBank()
        let composer = try bank.composer()
        let request = try await inspect(WebsiteWire.budget, composer)
        XCTAssertEqual(request.unitLimit, 375_000)
        XCTAssertEqual(request.unitPrice, 10_000)
        XCTAssertTrue(request.hasBudget)
        do {
            _ = try await request.prepare(rpc: composer.rpc, client: composer.client)
            XCTFail("Unsupported transaction settings were dropped")
        } catch { XCTAssertEqual(error as? WebsiteRequestError, .budget) }
        for wire in [WebsiteWire.duplicateBudget, WebsiteWire.appendedPrice, WebsiteWire.extraTransfer, WebsiteWire.changedPermissions] {
            do {
                _ = try await inspect(wire, composer)
                XCTFail("Unverified request was accepted")
            } catch {}
        }
        let counts = await bank.counts()
        XCTAssertEqual(counts.0, 0)
        XCTAssertEqual(counts.1, 0)
        XCTAssertEqual(counts.2, 0)
    }

    func testReplayIdentityIgnoresBlockhashAndLookupPlacementButBindsExactTerms() async throws {
        let bank = try SwapBank()
        let composer = try bank.composer()
        let direct = try await inspect(WebsiteWire.direct, composer)
        for wire in [WebsiteWire.legacy, WebsiteWire.newHash] {
            let other = try await inspect(wire, composer)
            XCTAssertEqual(other.intentDigest, direct.intentDigest)
            XCTAssertNotEqual(other.transaction.fingerprint, direct.transaction.fingerprint)
        }
        let worse = try await inspect(WebsiteWire.lowMinimum, composer)
        XCTAssertNotEqual(worse.intentDigest, direct.intentDigest)
        do {
            _ = try await worse.prepare(rpc: composer.rpc, client: composer.client)
            XCTFail("Artificially low minimum accepted")
        } catch { XCTAssertEqual(error as? WebsiteRequestError, .route) }
        let counts = await bank.counts()
        XCTAssertEqual(counts.1, 0)
        XCTAssertEqual(counts.2, 0)
    }

    func testMemberAndVerifiedLookupRequirementsHoldBeforePricesAndAfterWallet() async throws {
        let bank = try SwapBank()
        let composer = try bank.composer()
        let direct = try packet()
        for (creator, index) in [(E.creator, UInt8(1)), (E.vault, 0), (E.hash, 0)] {
            do {
                _ = try await direct.inspect(multisig: E.squad, vaultIndex: index, creator: creator, rpc: composer.rpc)
                XCTFail("Wrong vault or member")
            } catch {}
        }
        for issue in [SwapBank.SiteFault.wrongOwner, .deactivated, .extending, .tableMismatch] {
            await bank.website(issue)
            do {
                _ = try await inspect(WebsiteWire.direct, composer)
                XCTFail("Invalid website lookup table accepted")
            } catch {}
        }
        await bank.website(.none)
        let request = try await inspect(WebsiteWire.direct, composer)
        let review = try await request.prepare(rpc: composer.rpc, client: composer.client)
        await bank.website(.expired)
        do {
            try await review.revalidate(rpc: composer.rpc, client: composer.client)
            XCTFail("Expired site blockhash")
        } catch { XCTAssertEqual(error as? WebsiteRequestError, .expired) }
        await bank.website(.none)
        for issue in [SwapBank.Fault.badTable, .network, .freshRoute, .thinPool, .unexpectedProgram, .upgrade, .lowOutput] {
            await bank.change(issue)
            do {
                try await review.revalidate(rpc: composer.rpc, client: composer.client)
                XCTFail("Site review ignored \(issue)")
            } catch {}
        }
        let counts = await bank.counts()
        XCTAssertEqual(counts.2, 0)
    }

    func testSimpleSOLTransferRemainsASeparateLocallyDecodedAction() async throws {
        let bank = try SwapBank()
        let request = try await inspect(WebsiteWire.transfer, bank.composer())
        guard case .transfer(let payment) = request.action else { return XCTFail("Missing transfer") }
        XCTAssertEqual(payment.from.value, E.vault)
        XCTAssertEqual(payment.to.value, "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A")
        XCTAssertEqual(payment.amount.value, "0.00025")
        XCTAssertFalse(request.hasBudget)
    }
}
