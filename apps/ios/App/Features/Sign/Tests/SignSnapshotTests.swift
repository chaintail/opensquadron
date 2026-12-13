import ChainCore
@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

private struct SnapshotNoopBackend: SignChainBackend {
    func readProposal(multisig: String, index: String) async throws -> SignReadOutcome {
        .endpointMismatch(endpoints: [])
    }

    func prepareTransaction(action: SignSheetAction, read: VerifiedSigningRead, member: String) async throws -> (transaction: UnsignedTransaction, executeChecked: Bool) {
        throw SignPrepareError.failed("unused")
    }

    func sendSignedTransaction(_ signedB64: String) async throws -> String { "" }

    func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus {
        RpcSignatureStatus(signature: signature, slot: 1, confirmationStatus: .confirmed, err: nil)
    }
}

private struct SnapshotWallet: SignWallet {
    let identity: SignWalletIdentity?

    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        throw SignWalletError.declined
    }
}

/// Snapshot tests for S11 Sign Sheet across Ready, Flagged/Ack, Holding, Blocked (Endpoint mismatch,
/// Execute check failed, Too large), Wallet, Sending, Result (Approved/Failed) and Settlement states
/// in Light, Dark and AX2. Writes PNGs when `IOS_SNAPSHOT_DIR` is set.
final class SignSnapshotTests: XCTestCase {
    private let fixedNowMs: Int64 = 1_796_385_500_000

    private func loadFixtures() throws -> CoreFixtureSet {
        let loader = try CoreFixtureLoader { name in
            try XCTUnwrap(ShellFixtures.data("core", name), "Missing bundled core fixture \(name)")
        }
        return try loader.loadAll()
    }

    private func makeRead(from p: ProposalView, snapshot: SquadronSnapshot) -> VerifiedSigningRead {
        VerifiedSigningRead(
            endpoints: p.read.endpoints,
            slot: UInt64(p.read.accounts.map(\.slot).max() ?? 0),
            multisig: p.multisig.value,
            index: p.index.value,
            txKind: p.kind,
            status: p.status,
            stale: p.stale,
            statusAtMs: p.statusAt,
            executableAtMs: p.executableAt,
            threshold: Int(p.threshold),
            timeLockSec: snapshot.timeLockSec,
            rejectCutoff: Int(p.rejectCutoff),
            voters: snapshot.members.filter(\.vote).map(\.key.value),
            executors: snapshot.members.filter(\.execute).map(\.key.value),
            approved: p.approved.map(\.value),
            rejected: p.rejected.map(\.value),
            cancelled: p.cancelled.map(\.value),
            vaultIndex: p.vaultIndex.map(Int.init),
            vaultAddress: p.vaultIndex.flatMap { idx in snapshot.vaults.first(where: { $0.index == idx })?.address.value },
            actions: p.actions,
            flags: p.flags,
            payloadHashHex: "0123456789abcdef",
            chainNowMs: fixedNowMs,
            readAtMs: fixedNowMs
        )
    }

    @MainActor
    func testS11SignSheetSnapshots() throws {
        let set = try loadFixtures()
        let folder = ProcessInfo.processInfo.environment["IOS_SNAPSHOT_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let folder { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }

        let controllerKey = set.snapshot.members[1].key.value
        let otherMemberKey = set.snapshot.members[0].key.value
        let wallet = SnapshotWallet(identity: SignWalletIdentity(walletName: "Phantom", publicKey: controllerKey))
        let backend = SnapshotNoopBackend()

        let p3 = try XCTUnwrap(set.proposals.first { $0.index.value == "3" })
        let p4 = try XCTUnwrap(set.proposals.first { $0.index.value == "4" })
        let p6 = try XCTUnwrap(set.proposals.first { $0.index.value == "6" })
        let p7 = try XCTUnwrap(set.proposals.first { $0.index.value == "7" })

        let read3 = makeRead(from: p3, snapshot: set.snapshot)
        let read4 = makeRead(from: p4, snapshot: set.snapshot)
        let read6 = makeRead(from: p6, snapshot: set.snapshot)
        let read7 = makeRead(from: p7, snapshot: set.snapshot)
        let after6 = VerifiedSigningRead(
            endpoints: read6.endpoints, slot: read6.slot, multisig: read6.multisig, index: read6.index,
            txKind: read6.txKind, status: .approved, stale: false, statusAtMs: fixedNowMs,
            executableAtMs: fixedNowMs + 600_000, threshold: read6.threshold, timeLockSec: read6.timeLockSec,
            rejectCutoff: read6.rejectCutoff, voters: read6.voters, executors: read6.executors,
            approved: read6.approved + [controllerKey], rejected: read6.rejected, cancelled: read6.cancelled,
            vaultIndex: read6.vaultIndex, vaultAddress: read6.vaultAddress, actions: read6.actions,
            flags: read6.flags, payloadHashHex: read6.payloadHashHex, chainNowMs: fixedNowMs, readAtMs: fixedNowMs
        )

        let dummyTx = UnsignedTransaction(
            version: .legacy, wireHex: "01", wireB64: "AQ==", messageHex: "00",
            byteLength: 240, requiredSigners: [controllerKey], signatures: []
        )
        let fixtureSig = Base58.encode(Data(repeating: 0x3b, count: 64))
        let reqAddr = try Address(Base58.encode(Data(repeating: 0x4c, count: 32)))
        let fillSig = try Sig(Base58.encode(Data(repeating: 0x5d, count: 64)))
        let refundSig = try Sig(Base58.encode(Data(repeating: 0x6e, count: 64)))

        func makeView(
            phase: SignPhase,
            action: SignSheetAction,
            proposal: ProposalView,
            settlement: Settlement? = nil,
            acknowledged: Bool = false,
            holdProgress: CGFloat? = nil
        ) -> AnyView {
            let ctrl = SignSessionController(
                previewPhase: phase,
                multisig: proposal.multisig.value,
                index: proposal.index.value,
                action: action,
                projection: proposal,
                wallet: wallet,
                settlement: settlement,
                acknowledged: acknowledged,
                backend: backend,
                nowProvider: { [fixedNowMs] in fixedNowMs }
            )
            return AnyView(
                SignSheetView(
                    controller: ctrl,
                    onClose: {},
                    nowOverrideMs: fixedNowMs,
                    previewHoldProgress: holdProgress
                )
            )
        }

        let specs: [(name: String, width: CGFloat, height: CGFloat, dark: Bool, typeSize: DynamicTypeSize, view: AnyView)] = [
            ("s11-ready-approve-light", 393, 620, false, .large, makeView(phase: .ready(read: read6, prepared: dummyTx, executeChecked: false, changed: false), action: .approve, proposal: p6)),
            ("s11-ready-approve-dark", 393, 620, true, .large, makeView(phase: .ready(read: read6, prepared: dummyTx, executeChecked: false, changed: false), action: .approve, proposal: p6)),
            ("s11-ready-ack-light", 393, 760, false, .large, makeView(phase: .ready(read: read3, prepared: dummyTx, executeChecked: false, changed: false), action: .approve, proposal: p3, acknowledged: false)),
            ("s11-ready-ack-dark", 393, 760, true, .large, makeView(phase: .ready(read: read3, prepared: dummyTx, executeChecked: false, changed: false), action: .approve, proposal: p3, acknowledged: true)),
            ("s11-blocked-unknown-light", 393, 760, false, .large, makeView(phase: .blocked(read: read7, reason: .unknownInstruction), action: .approve, proposal: p7)),
            ("s11-holding-light", 393, 620, false, .large, makeView(phase: .ready(read: read6, prepared: dummyTx, executeChecked: false, changed: false), action: .approve, proposal: p6, holdProgress: 0.5)),
            ("s11-mismatch-light", 393, 500, false, .large, makeView(phase: .blocked(read: nil, reason: .endpoints(endpoints: p6.read.endpoints)), action: .approve, proposal: p6)),
            ("s11-mismatch-dark", 393, 500, true, .large, makeView(phase: .blocked(read: nil, reason: .endpoints(endpoints: p6.read.endpoints)), action: .approve, proposal: p6)),
            ("s11-exec-failed-light", 393, 580, false, .large, makeView(phase: .blocked(read: read6, reason: .executeCheck(detail: "PriceBandPassed")), action: .execute, proposal: p6)),
            ("s11-too-large-light", 393, 620, false, .large, makeView(phase: .blocked(read: read6, reason: .linkTooLarge(walletName: "Phantom", byteLength: 2650, limit: 2048, webURL: SignRules.webProposalURL(host: "app.opensquadron.com", multisig: p6.multisig.value, index: p6.index.value))), action: .execute, proposal: p6)),
            ("s11-too-large-dark", 393, 620, true, .large, makeView(phase: .blocked(read: read6, reason: .linkTooLarge(walletName: "Phantom", byteLength: 2650, limit: 2048, webURL: SignRules.webProposalURL(host: "app.opensquadron.com", multisig: p6.multisig.value, index: p6.index.value))), action: .execute, proposal: p6)),
            ("s11-wallet-light", 393, 460, false, .large, makeView(phase: .wallet(read: read6, walletName: "Phantom"), action: .approve, proposal: p6)),
            ("s11-sending-light", 393, 460, false, .large, makeView(phase: .sending(read: read6, signature: fixtureSig, pendingSigner: nil), action: .approve, proposal: p6)),
            ("s11-sending-dark", 393, 460, true, .large, makeView(phase: .sending(read: read6, signature: fixtureSig, pendingSigner: nil), action: .approve, proposal: p6)),
            ("s11-other-member-executing-light", 393, 480, false, .large, makeView(phase: .sending(read: read6, signature: fixtureSig, pendingSigner: otherMemberKey), action: .execute, proposal: p6)),
            ("s11-other-member-executing-dark", 393, 480, true, .large, makeView(phase: .sending(read: read6, signature: fixtureSig, pendingSigner: otherMemberKey), action: .execute, proposal: p6)),
            ("s11-unreadable-pending-light", 393, 620, false, .large, makeView(phase: .blocked(read: read6, reason: .pendingSubmissionUnreadable(detail: "A pending submission record on this device could not be read in full. Check status on both endpoints before signing again.", signature: fixtureSig, pendingSigner: nil, rawEntry: "{}", wholeStoreCorrupt: false)), action: .approve, proposal: p6)),
            ("s11-unreadable-pending-dark", 393, 620, true, .large, makeView(phase: .blocked(read: read6, reason: .pendingSubmissionUnreadable(detail: "A pending submission record on this device could not be read in full. Check status on both endpoints before signing again.", signature: fixtureSig, pendingSigner: nil, rawEntry: "{}", wholeStoreCorrupt: false)), action: .approve, proposal: p6)),
            ("s11-done-approved-light", 393, 500, false, .large, makeView(phase: .done(read: read6, after: after6, signature: fixtureSig, completedAtMs: fixedNowMs), action: .approve, proposal: p6)),
            ("s11-done-approved-dark", 393, 500, true, .large, makeView(phase: .done(read: read6, after: after6, signature: fixtureSig, completedAtMs: fixedNowMs), action: .approve, proposal: p6)),
            ("s11-failed-declined-light", 393, 480, false, .large, makeView(phase: .failed(read: read6, word: "Not sent", message: "The wallet closed before signing.", signature: nil), action: .approve, proposal: p6)),
            ("s11-settlement-waiting-light", 393, 560, false, .large, makeView(phase: .done(read: read4, after: read4, signature: fixtureSig, completedAtMs: fixedNowMs), action: .execute, proposal: p4, settlement: .pending(SettlementPending(request: reqAddr, expiresAt: fixedNowMs + 44_000)))),
            ("s11-settlement-waiting-dark", 393, 560, true, .large, makeView(phase: .done(read: read4, after: read4, signature: fixtureSig, completedAtMs: fixedNowMs), action: .execute, proposal: p4, settlement: .pending(SettlementPending(request: reqAddr, expiresAt: fixedNowMs + 44_000)))),
            ("s11-settlement-filled-light", 393, 560, false, .large, makeView(phase: .done(read: read4, after: read4, signature: fixtureSig, completedAtMs: fixedNowMs), action: .execute, proposal: p4, settlement: .filled(SettlementFilled(fillSig: fillSig)))),
            ("s11-settlement-refunded-light", 393, 580, false, .large, makeView(phase: .done(read: read4, after: read4, signature: fixtureSig, completedAtMs: fixedNowMs), action: .execute, proposal: p4, settlement: .refunded(SettlementRefunded(reason: "Collateral back in Vault 0", refundSig: refundSig)))),
            ("s11-ready-ax2-light", 393, 852, false, .accessibility2, makeView(phase: .ready(read: read6, prepared: dummyTx, executeChecked: false, changed: false), action: .approve, proposal: p6)),
        ]

        for spec in specs {
            let image = try snapshot(
                view: spec.view,
                width: spec.width,
                height: spec.height,
                dark: spec.dark,
                typeSize: spec.typeSize
            )
            XCTAssertEqual(image.size.width, spec.width, accuracy: 1, spec.name)
            XCTAssertEqual(image.size.height, spec.height, accuracy: 1, spec.name)
            if let folder, let png = image.pngData() {
                try png.write(to: folder.appendingPathComponent("\(spec.name).png"))
            }
        }
    }

    @MainActor
    private func snapshot(
        view: AnyView,
        width: CGFloat,
        height: CGFloat,
        dark: Bool,
        typeSize: DynamicTypeSize
    ) throws -> UIImage {
        let wrapped = view
            .environment(\.kitNarrow, width <= 375)
            .environment(\.dynamicTypeSize, typeSize)
            .environment(\.colorScheme, dark ? .dark : .light)

        let host = UIHostingController(rootView: wrapped)
        host.overrideUserInterfaceStyle = dark ? .dark : .light
        host.view.backgroundColor = dark ? .black : .systemBackground

        let targetSize = CGSize(width: width, height: height)
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(origin: .zero, size: targetSize))
        window.overrideUserInterfaceStyle = dark ? .dark : .light
        window.backgroundColor = dark ? .black : .systemBackground
        window.frame = CGRect(origin: .zero, size: targetSize)

        let container = UIViewController()
        container.overrideUserInterfaceStyle = dark ? .dark : .light
        container.view.backgroundColor = dark ? .black : .systemBackground
        container.view.frame = CGRect(origin: .zero, size: targetSize)
        container.addChild(host)
        container.view.addSubview(host.view)
        host.view.frame = CGRect(origin: .zero, size: targetSize)
        host.didMove(toParent: container)

        window.rootViewController = container
        window.makeKeyAndVisible()

        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        host.view.layoutIfNeeded()

        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        let image = UIGraphicsImageRenderer(size: targetSize, format: format).image { _ in
            host.view.drawHierarchy(in: CGRect(origin: .zero, size: targetSize), afterScreenUpdates: true)
        }

        host.willMove(toParent: nil)
        host.view.removeFromSuperview()
        host.removeFromParent()
        window.isHidden = true
        window.rootViewController = nil
        return image
    }
}
