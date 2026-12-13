@testable import ChainCore
import CryptoKit
import Foundation
import XCTest

/// Rebind the unsigned public SDK vectors to an in-memory test key. Every
/// message has a zero blockhash. There is no send, signMessage or wallet API.
private struct AgentBank: RpcTransport {
    typealias V = AgentSDKVectors
    enum Layout: CaseIterable { case direct, lookup, buffered }
    enum Fault: CaseIterable {
        case none, wrongCluster, historyMismatch, executionError, alteredSignature, forgedSigner, alternateCreator
        case unsignedRole, changedRole, wrongProposal, disagreeingAccount, changedPlan, changedTable, changedMemo
        case staleIndex, writable, extraInstruction, badBuffer, expiredMembership, noAgentMemo
        case wrongVersion, versionDisagreement
    }
    let member = SquadronSDKVectors.members[0]
    let agent: String
    let runID = "Sdk_R-1"
    let layout: Layout
    let fault: Fault
    let history: String
    let signature: String
    let accounts: [String: Data]

    init(_ layout: Layout, fault: Fault = .none) throws {
        self.layout = layout
        self.fault = fault
        let key = Curve25519.Signing.PrivateKey()
        let pub = key.publicKey.rawRepresentation
        agent = Base58.encode(pub)
        var squad = try ByteCodec.decodeCanonicalBase64(V.multisigAccount)
        var tx = try ByteCodec.decodeCanonicalBase64(
            layout == .direct ? V.directAccount : (layout == .lookup ? V.lookupAccount : V.bufferedAccount)
        )
        var proposal = try ByteCodec.decodeCanonicalBase64(V.proposalAccount)
        var table = try ByteCodec.decodeCanonicalBase64(V.altAccount)
        var wire = try ByteCodec.decodeCanonicalBase64(
            layout == .direct ? V.directMessage : (layout == .lookup ? V.lookupMessage : V.bufferedMessage)
        )
        squad.replaceSubrange((squad.count - 33)..<(squad.count - 1), with: pub)
        switch fault {
        case .unsignedRole: squad[squad.count - 1] = 0
        case .changedRole: squad[squad.count - 1] = 7
        case .expiredMembership: squad[squad.count - 66] ^= 1
        default: break
        }
        if fault != .alternateCreator { tx.replaceSubrange(40..<72, with: pub) }
        if fault == .wrongProposal { proposal[40] ^= 1 }
        if fault == .changedTable { table[56] ^= 1 }
        wire.replaceSubrange(5..<37, with: pub)
        if layout == .buffered && fault != .badBuffer {
            let address = try SquadsPda.transactionBuffer(multisig: V.squad, creator: agent, bufferIndex: 1).address
            wire.replaceSubrange(101..<133, with: try Base58.decodePublicKey(address))
        }
        if fault == .changedMemo {
            let memo = try XCTUnwrap(wire.range(of: Data("agent:Sdk_R-1".utf8)))
            wire[memo.lowerBound] ^= 1
        }
        if fault == .staleIndex { wire[wire.count - 9] ^= 1 }
        if fault == .writable { wire[3] = 2 }
        if fault == .extraInstruction { wire.append(1) }
        let signer = fault == .forgedSigner ? Curve25519.Signing.PrivateKey() : key
        let signed = try signer.signature(for: wire)
        signature = Base58.encode(signed)
        if fault == .alteredSignature { wire[10] ^= 1 }
        history = (Data([1]) + signed + wire).base64EncodedString()
        accounts = [V.squad: squad, V.tx: tx, V.proposal: proposal, V.table: table]
    }

    func verify() async throws -> AgentProposalEvidence {
        let rpc = try SolanaRpcClient(
            endpoint: "https://rpc.alpha.example", verificationEndpoint: "https://rpc.beta.test", transport: self
        )
        let keys = try [
            IxKey(pubkey: Address(V.vault), isSigner: true, isWritable: true),
            IxKey(pubkey: Address(member), isSigner: false, isWritable: true)
        ]
        var instructions = try [Ix(
            programId: Address(SquadsPda.systemProgramId), keys: keys,
            dataB64: fault == .changedPlan ? "AQ==" : V.transfer
        )]
        if layout == .buffered {
            instructions.append(try Ix(
                programId: Address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
                keys: [], dataB64: Data(repeating: 65, count: 840).base64EncodedString()
            ))
        }
        let plan = try InnerPlan(
            vaultIndex: 1, instructions: instructions, lookupTables: [Address(V.table)], ephemeralSigners: 0,
            actions: [], memo: fault == .noAgentMemo ? nil : "agent:" + runID
        )
        return try await AgentProposalEvidence.read(
            rpc: rpc, multisig: V.squad, member: member, agent: agent, index: V.index,
            runID: runID, signature: signature, plan: plan
        )
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let request = try StrictJSON.parse(body)
        let params = request["params"]?.arrayValue ?? []
        let secondary = endpoint.host == "rpc.beta.test"
        func reply(_ value: JSONValue) -> Data {
            StrictJSON.encodeData(.object(["jsonrpc": .string("2.0"), "id": request["id"] ?? .null, "result": value]))
        }
        switch request["method"]?.stringValue {
        case "getGenesisHash":
            return reply(.string(secondary && fault == .wrongCluster ? "other" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getTransaction":
            guard params.first == .string(signature), params.last?["commitment"] == .string("finalized"),
                  params.last?["maxSupportedTransactionVersion"] == .int(0),
                  params.last?["encoding"] == .string("base64") else { throw AgentProposalEvidence.Failure.reference }
            return reply(.object([
                "slot": .int(secondary && fault == .historyMismatch ? 501 : 500),
                "version": .int(fault == .wrongVersion || (secondary && fault == .versionDisagreement) ? 1 : 0),
                "transaction": .array([.string(history), .string("base64")]),
                "meta": .object(["err": fault == .executionError ? .string("failure") : .null])
            ]))
        case "getMultipleAccounts":
            guard params.last?["commitment"] == .string("finalized"), params.last?["minContextSlot"] == .int(500),
                  let addresses = params.first?.arrayValue?.compactMap(\.stringValue),
                  addresses == [V.squad, V.tx, V.proposal, V.table]
            else { throw AgentProposalEvidence.Failure.accounts }
            let rows = addresses.map { address -> JSONValue in
                guard var data = accounts[address] else { return .null }
                if fault == .disagreeingAccount && secondary && address == V.tx { data[40] ^= 1 }
                return .object([
                    "lamports": .int(1_000_000), "executable": .bool(false),
                    "owner": .string(address == V.table ? LookupTables.programId : SquadsPda.programId),
                    "data": .array([.string(data.base64EncodedString()), .string("base64")])
                ])
            }
            return reply(.object(["context": .object(["slot": .int(600)]), "value": .array(rows)]))
        default:
            XCTFail("Unexpected RPC method for a read-only claim")
            throw AgentProposalEvidence.Failure.reference
        }
    }
}

final class AgentProposalTests: XCTestCase {
    func testFinalizedSDKDirectLookupAndBufferedMatch() async throws {
        for layout in AgentBank.Layout.allCases {
            let bank = try AgentBank(layout)
            let evidence = try await bank.verify()
            XCTAssertEqual(evidence.agent, bank.agent)
            XCTAssertEqual(evidence.createdAtSlot, 500)
            XCTAssertEqual(evidence.readAtSlot, 600)
            XCTAssertEqual(evidence.index, "9007199254740991")
            XCTAssertEqual(evidence.signature, bank.signature)
            XCTAssertEqual(evidence.buffered, layout == .buffered)
        }
    }

    func testNoAttributionWithoutCurrentRolePairedHistoryStoredBytesAndEnvelope() async throws {
        for fault in AgentBank.Fault.allCases where fault != .none {
            let bank = try AgentBank(fault == .badBuffer ? .buffered : .lookup, fault: fault)
            do {
                _ = try await bank.verify()
                XCTFail("Accepted \(fault)")
            } catch { }
        }
    }
}
