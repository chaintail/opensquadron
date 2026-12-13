import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

final class ProposalAdvisoryTests: XCTestCase {
    private func context(_ chain: ResendScriptedChain, member: String? = nil, trusted: Bool = true) throws -> AlertContext {
        let scope = try XCTUnwrap(AlertScope(member: member ?? chain.memberB, multisig: chain.multisigPda))
        return AlertContext(scope: scope, wallet: .phantom, settings: AppSettings(
            rpcPrimary: chain.primaryEndpoint, rpcSecondary: chain.secondaryEndpoint,
            serverUrl: trusted ? MemberAlertSignIn.apiOrigin : "https://other.example"
        ))
    }

    private func view(
        _ chain: ResendScriptedChain, approved: Bool = false, stale: Bool = false, match: Bool = true,
        creator: String? = nil, wrongDigest: Bool = false
    ) async throws -> ProposalView {
        let keys = [chain.multisigPda, chain.propPda, chain.txPda]
        let proof = try await chain.makeRpcClient().readVerified(keys).read
        let rows = try proof.accounts.map { item in
            VerifiedReadAccountsItem(
                address: try Address(item.address),
                dataHash: wrongDigest && item.address == chain.txPda ? String(repeating: "0", count: 64) : item.dataHash,
                slot: Int64(item.slot)
            )
        }
        let votes = approved ? [chain.memberA, chain.memberB] : [chain.memberA]
        return try ProposalView(
            multisig: Address(chain.multisigPda), index: U64(String(chain.txIndex)), kind: .vault,
            status: approved ? .approved : .active, stale: stale, statusAt: 1_700_000_000_000,
            threshold: 2, rejectCutoff: 1, approved: votes.map { try Address($0) }, rejected: [], cancelled: [],
            creator: Address(creator ?? chain.memberA), vaultIndex: 0, memo: "agent:forged", actions: [], flags: [],
            read: VerifiedRead(accounts: rows, endpoints: proof.endpoints, match: match),
            pdas: ProposalViewPdas(transaction: Address(chain.txPda), proposal: Address(chain.propPda))
        )
    }

    private func finding(
        _ verdict: FindingVerdict = .pass, at: Int64 = agentNow, sourceAt: Int64? = nil,
        stale: Bool = false, sources: Bool = true
    ) -> Finding {
        Finding(
            check: "price", verdict: verdict, title: "Price comparison", inputs: ["toleranceBps": "50"],
            sources: sources ? [ReadingString(
                value: "1.02", source: .pyth, observedAt: at, sourceAt: sourceAt, slot: 700, stale: stale
            )] : []
        )
    }

    func testReceiptAndMemberMustMatchBeforeSendingProposalReference() async throws {
        let chain = try ResendScriptedChain()
        let trusted = try context(chain)
        let api = AgentAPI(transport: { _ in
            XCTFail("The server must not see an unverified proposal reference")
            return (500, Data())
        })
        let original = try await view(chain)
        let cases: [(ProposalView, AlertContext, AgentIssue)] = [
            (original, try context(chain, trusted: false), .changed),
            (original, try context(chain, member: chain.recipient), .membership),
            (try await view(chain, stale: true), trusted, .changed),
            (try await view(chain, match: false), trusted, .changed),
            (try await view(chain, creator: chain.memberB), trusted, .changed),
            (try await view(chain, approved: true), trusted, .changed),
            (try await view(chain, wrongDigest: true), trusted, .changed)
        ]
        for (proposal, context, issue) in cases {
            do {
                _ = try await ProposalAdvisory.read(proposal, context: context, api: api, rpcTransport: chain) { true }
                XCTFail("Unverified proposal")
            } catch { XCTAssertEqual(error as? AgentIssue, issue) }
        }
        XCTAssertEqual(chain.totalSendCount, 0)
    }

    func testDiscardResultWhenAnotherVoteArrivesDuringRead() async throws {
        let chain = try ResendScriptedChain()
        let proposal = try await view(chain)
        let body = try JSONEncoder().encode([finding()])
        let api = AgentAPI(transport: { _ in
            chain.setLanded(true)
            return (200, body)
        })
        do {
            _ = try await ProposalAdvisory.read(proposal, context: context(chain), api: api, rpcTransport: chain) { true }
            XCTFail("Stale response accepted")
        } catch { XCTAssertEqual(error as? AgentIssue, .changed) }
        XCTAssertEqual(chain.totalSendCount, 0)
    }

    func testMissingOldFutureAndStaleSourcesNeverPassAndStopStaysVisible() async throws {
        let chain = try ResendScriptedChain()
        let proposal = try await view(chain)
        let current = finding()
        let report = ProposalAdvisory(proposal: proposal, context: try context(chain), findings: [current], received: agentNow)
        XCTAssertEqual(report.overall(now: agentNow), .pass)
        XCTAssertEqual(report.overall(now: agentNow + 120_001), .review)
        XCTAssertEqual(report.overall(now: agentNow - 1), .review)
        XCTAssertEqual(report.age(of: finding(sources: false), now: agentNow), .unknown)
        XCTAssertEqual(report.age(of: finding(at: agentNow + 1), now: agentNow), .unknown)
        XCTAssertEqual(report.age(of: finding(sourceAt: agentNow + 1), now: agentNow), .unknown)
        XCTAssertEqual(report.age(of: finding(sourceAt: agentNow - 120_001), now: agentNow), .old)
        XCTAssertEqual(report.verdict(finding(stale: true), now: agentNow), .review)
        XCTAssertEqual(report.verdict(finding(.stop, stale: true), now: agentNow), .stop)
        let mixed = ProposalAdvisory(
            proposal: proposal, context: report.context, findings: [current, finding(.stop, sources: false)], received: agentNow
        )
        XCTAssertEqual(mixed.overall(now: agentNow), .stop)
    }

}
