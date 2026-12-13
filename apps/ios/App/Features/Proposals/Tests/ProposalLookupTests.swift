import ChainCore
@testable import OpenSquadron
import XCTest

private struct LookupRPC: RpcTransport {
    enum Fault { case none, network, mismatch }
    let chain: ResendScriptedChain
    var fault: Fault = .none

    func post(endpoint: URL, body: Data) async throws -> Data {
        let input = try StrictJSON.parse(body)
        let method = input["method"]?.stringValue
        guard method == "getGenesisHash" || method == "getMultipleAccounts" else {
            XCTFail("A public link made an unexpected RPC request")
            throw RpcError.protocolViolation("Only targeted reads are allowed")
        }
        let response = try await chain.post(endpoint: endpoint, body: body)
        if endpoint.absoluteString == chain.secondaryEndpoint {
            var text = String(decoding: response, as: UTF8.self)
            let addresses = input["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
            if fault == .network && method == "getGenesisHash" {
                text = text.replacingOccurrences(of: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", with: "devnet")
            } else if fault == .mismatch && addresses.contains(chain.propPda) {
                text = text.replacingOccurrences(of: "\"lamports\":2000000", with: "\"lamports\":2000001")
            }
            return Data(text.utf8)
        }
        return response
    }
}

private struct LookupWallet: SignWallet {
    let identity: SignWalletIdentity? = nil
    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        XCTFail("An imported link tried to sign")
        throw CancellationError()
    }
}

final class ProposalLookupTests: XCTestCase {
    private func settings(_ chain: ResendScriptedChain) -> AppSettings {
        AppSettings(rpcPrimary: chain.primaryEndpoint, rpcSecondary: chain.secondaryEndpoint)
    }

    func testWrongNetworkDisagreementAndMissingIndexFailClosed() async throws {
        let chain = try ResendScriptedChain()
        func lookup(_ index: String) throws -> ProposalLookup {
            let link = try XCTUnwrap(PublicProposalLink(multisig: chain.multisigPda, index: index))
            return ProposalLookup(id: UUID(), link: link, settings: settings(chain),
                                  mode: .none, scope: UUID(), currentSquadron: nil)
        }
        do {
            _ = try await VerifiedProposalLookup.read(lookup("4"), transport: LookupRPC(chain: chain, fault: .network))
            XCTFail("Wrong network accepted")
        } catch { XCTAssertEqual(error as? MainnetVerificationError, .wrongNetwork) }
        do {
            _ = try await VerifiedProposalLookup.read(lookup("4"), transport: LookupRPC(chain: chain, fault: .mismatch))
            XCTFail("Disagreement accepted")
        } catch { XCTAssertTrue(error is VerificationMismatchError, "\(error)") }
        for index in ["3", "18446744073709551615"] {
            do {
                _ = try await VerifiedProposalLookup.read(lookup(index), transport: LookupRPC(chain: chain))
                XCTFail("Missing proposal opened")
            } catch { XCTAssertEqual(error as? ProposalLookupError, .missing) }
        }
        XCTAssertEqual(chain.totalSendCount, 0)
    }

    @MainActor
    func testPreviewAndConfirmationAreDifferentForEveryIdentity() async throws {
        let chain = try ResendScriptedChain()
        let link = try XCTUnwrap(PublicProposalLink(multisig: chain.multisigPda, index: "4"))
        for mode: IdentityMode in [.none, .watch(chain.memberA), .wallet(.phantom, chain.memberB)] {
            let defaults = I05TestHelper.makeEphemeralDefaults()
            let old = mode.canSign ? chain.multisigPda : chain.recipient
            let initial = SquadronBook.empty.adding(old).opening(old)
            let roster = SquadronsStore(defaults: defaults, initialBook: initial, initialItems: [])
            let identity = IdentityStore(connector: StubWalletConnector(), defaults: defaults, initialMode: mode)
            let config = SettingsStore(defaults: defaults, initialSettings: settings(chain))
            let rpc = LookupRPC(chain: chain)
            let store = ProposalsStore.live(identity: identity, settings: config, squadrons: roster,
                                            wallet: LookupWallet(), rpcTransport: rpc,
                                            pendingStore: InMemoryPendingSubmissionStore())
            let input = ProposalLookup(id: UUID(), link: link, settings: config.settings, mode: mode,
                                       scope: store.scopeID, currentSquadron: old)
            let proof = try await VerifiedProposalLookup.read(input, transport: rpc)
            XCTAssertEqual(proof.proposal.pdas.transaction.value, chain.txPda)
            XCTAssertEqual(proof.proposal.pdas.proposal.value, chain.propPda)
            XCTAssertEqual(proof.preview.threshold, 2)
            XCTAssertEqual(proof.preview.memberCount, 2)
            let another = ProposalLookup(id: UUID(), link: link, settings: config.settings, mode: mode,
                                         scope: store.scopeID, currentSquadron: old)
            XCTAssertFalse(store.acceptReview(proof, request: another, squadrons: roster, foreground: true))
            XCTAssertFalse(store.acceptReview(proof, request: input, squadrons: roster, foreground: false))
            XCTAssertEqual(roster.currentMultisig, old)
            XCTAssertNil(store.acceptedReview)
            XCTAssertTrue(store.acceptReview(proof, request: input, squadrons: roster, foreground: true))
            XCTAssertFalse(store.acceptReview(proof, request: input, squadrons: roster, foreground: true))
            XCTAssertEqual(store.acceptedReview, input.id)
            XCTAssertEqual(roster.currentMultisig, chain.multisigPda)
            XCTAssertEqual(store.proposal(multisig: chain.multisigPda, index: "4"), proof.proposal)
            XCTAssertEqual(store.viewer, ProposalsStore.viewer(for: mode))
            XCTAssertEqual(identity.mode, mode)
            XCTAssertNil(identity.connectingWallet)
            XCTAssertNil(store.debugPresentedSignRequest)
            XCTAssertTrue(store.submissions.isEmpty)
            _ = try config.saveEndpoint("https://changed.example.net", for: .primary).get()
            XCTAssertNil(store.acceptedReview)
            XCTAssertFalse(store.acceptReview(proof, request: input, squadrons: roster, foreground: true))
        }
        XCTAssertEqual(chain.totalSendCount, 0)
    }
}
