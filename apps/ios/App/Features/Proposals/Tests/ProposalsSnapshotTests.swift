import ChainCore
@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

/// Snapshot tests for S09 Proposals and S10 Proposal Detail in Light and Dark, narrow 375 pt,
/// and Dynamic Type accessibility sizes. Writes PNGs when `IOS_SNAPSHOT_DIR` is set.
final class ProposalsSnapshotTests: XCTestCase {
    private let fixedNowMs: Int64 = 1_796_385_500_000

    private func loadFixtures() throws -> CoreFixtureSet {
        let loader = try CoreFixtureLoader { name in
            try XCTUnwrap(ShellFixtures.data("core", name), "Missing bundled core fixture \(name)")
        }
        return try loader.loadAll()
    }

    @MainActor
    func testS09AndS10Snapshots() throws {
        let set = try loadFixtures()
        let folder = ProcessInfo.processInfo.environment["IOS_SNAPSHOT_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let folder { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }

        let controllerKey = set.snapshot.members[1].key.value
        let signerViewer = ProposalViewer(key: controllerKey, canSign: true, walletName: "Phantom")
        let watchViewer = ProposalViewer(key: controllerKey, canSign: false)

        // Build enriched venue context for proposal #6 (perp.close) and #4 (perp.open)
        let solReading = ReadingExact(
            value: try Exact("141.80"),
            source: .jupiter,
            observedAt: fixedNowMs - 4_000,
            sourceAt: fixedNowMs - 4_000,
            stale: false,
            endpoint: nil
        )
        let solExposure = ExposureLine(
            asset: "SOL",
            spotUsd: try Exact("283.60"),
            perpUsd: try Exact("-141.80"),
            netUsd: try Exact("141.80"),
            grossUsd: try Exact("425.40"),
            navSharePct: try Exact("42.0")
        )
        let venueCtx = ProposalVenueContext(
            markPrice: solReading,
            position: set.positions.first,
            exposureLine: solExposure
        )

        let baseStore = ProposalsStore(
            snapshot: set.snapshot,
            proposals: set.proposals,
            positions: set.positions,
            venueContexts: ["6": venueCtx, "4": venueCtx],
            loadState: .loaded,
            viewer: signerViewer,
            nowOverrideMs: fixedNowMs
        )

        let emptyStore = ProposalsStore(
            snapshot: set.snapshot,
            proposals: set.proposals.filter { $0.status != .active },
            loadState: .loaded,
            viewer: signerViewer,
            nowOverrideMs: fixedNowMs
        )

        let loadingStore = ProposalsStore(
            snapshot: nil,
            proposals: [],
            loadState: .loading,
            viewer: signerViewer,
            nowOverrideMs: fixedNowMs,
            reloadHandler: {}
        )

        let errorStore = ProposalsStore(
            snapshot: set.snapshot,
            proposals: set.proposals,
            loadState: .error(ProposalWords.readError),
            viewer: signerViewer,
            nowOverrideMs: fixedNowMs
        )

        let watchStore = ProposalsStore(
            snapshot: set.snapshot,
            proposals: set.proposals,
            loadState: .loaded,
            viewer: watchViewer,
            nowOverrideMs: fixedNowMs
        )

        // S10 extra states: endpoint mismatch & ready-to-execute
        let p6 = try XCTUnwrap(set.proposals.first { $0.index.value == "6" })
        let mismatchP6 = ProposalView(
            multisig: p6.multisig, index: p6.index, kind: p6.kind, status: p6.status,
            stale: p6.stale, statusAt: p6.statusAt, executableAt: p6.executableAt,
            threshold: p6.threshold, rejectCutoff: p6.rejectCutoff,
            approved: p6.approved, rejected: p6.rejected, cancelled: p6.cancelled,
            creator: p6.creator, vaultIndex: p6.vaultIndex, memo: p6.memo,
            actions: p6.actions, flags: p6.flags, simulation: p6.simulation,
            executeCheck: p6.executeCheck,
            read: VerifiedRead(accounts: p6.read.accounts, endpoints: p6.read.endpoints, match: false),
            pdas: p6.pdas, innerMessageB64: p6.innerMessageB64
        )
        let mismatchStore = ProposalsStore(
            snapshot: set.snapshot,
            proposals: [mismatchP6],
            loadState: .loaded,
            viewer: signerViewer,
            nowOverrideMs: fixedNowMs
        )

        let p5 = try XCTUnwrap(set.proposals.first { $0.index.value == "5" })
        let readyP5 = ProposalView(
            multisig: p5.multisig, index: p5.index, kind: p5.kind, status: .approved,
            stale: false, statusAt: p5.statusAt, executableAt: fixedNowMs - 10_000,
            threshold: p5.threshold, rejectCutoff: p5.rejectCutoff,
            approved: p5.approved, rejected: p5.rejected, cancelled: p5.cancelled,
            creator: p5.creator, vaultIndex: p5.vaultIndex, memo: p5.memo,
            actions: p5.actions, flags: p5.flags, simulation: p5.simulation,
            executeCheck: SimulationCheck(scope: .execute, verdict: .confirmed, unitsConsumed: 142_000, diffs: []),
            read: p5.read, pdas: p5.pdas, innerMessageB64: p5.innerMessageB64
        )
        let readyStore = ProposalsStore(
            snapshot: set.snapshot,
            proposals: [readyP5],
            loadState: .loaded,
            viewer: signerViewer,
            nowOverrideMs: fixedNowMs
        )

        let specs: [(name: String, width: CGFloat, height: CGFloat, dark: Bool, typeSize: DynamicTypeSize, view: AnyView)] = [
            // S09 Proposals
            ("s09-needs-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalsScreen(store: baseStore, initialTab: .needs) }.environmentObject(ShellBadges()))),
            ("s09-needs-dark", 393, 852, true, .large, AnyView(NavigationStack { ProposalsScreen(store: baseStore, initialTab: .needs) }.environmentObject(ShellBadges()))),
            ("s09-active-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalsScreen(store: baseStore, initialTab: .active) }.environmentObject(ShellBadges()))),
            ("s09-active-dark", 393, 852, true, .large, AnyView(NavigationStack { ProposalsScreen(store: baseStore, initialTab: .active) }.environmentObject(ShellBadges()))),
            ("s09-history-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalsScreen(store: baseStore, initialTab: .history) }.environmentObject(ShellBadges()))),
            ("s09-history-dark", 393, 852, true, .large, AnyView(NavigationStack { ProposalsScreen(store: baseStore, initialTab: .history) }.environmentObject(ShellBadges()))),
            ("s09-empty-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalsScreen(store: emptyStore, initialTab: .needs) }.environmentObject(ShellBadges()))),
            ("s09-loading-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalsScreen(store: loadingStore, initialTab: .needs) }.environmentObject(ShellBadges()))),
            ("s09-error-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalsScreen(store: errorStore, initialTab: .needs) }.environmentObject(ShellBadges()))),
            ("s09-watch-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalsScreen(store: watchStore) }.environmentObject(ShellBadges()))),
            ("s09-needs-375-light", 375, 667, false, .large, AnyView(NavigationStack { ProposalsScreen(store: baseStore, initialTab: .needs) }.environmentObject(ShellBadges()))),
            ("s09-needs-xxxl-light", 393, 852, false, .xxxLarge, AnyView(NavigationStack { ProposalsScreen(store: baseStore, initialTab: .needs) }.environmentObject(ShellBadges()))),

            // S10 Proposal Detail
            ("s10-hedge-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "6") })),
            ("s10-hedge-dark", 393, 852, true, .large, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "6") })),
            ("s10-flagged-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "7") })),
            ("s10-flagged-dark", 393, 852, true, .large, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "7") })),
            ("s10-mismatch-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: mismatchStore, proposalIndex: "6") })),
            ("s10-mismatch-dark", 393, 852, true, .large, AnyView(NavigationStack { ProposalDetailScreen(store: mismatchStore, proposalIndex: "6") })),
            ("s10-ready-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: readyStore, proposalIndex: "5") })),
            ("s10-ready-dark", 393, 852, true, .large, AnyView(NavigationStack { ProposalDetailScreen(store: readyStore, proposalIndex: "5") })),
            ("s10-locked-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "5") })),
            ("s10-raw-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "7", initialInstructionMode: .raw) })),
            ("s10-watch-light", 393, 852, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: watchStore, proposalIndex: "6") })),
            ("s10-hedge-ax2-light", 393, 852, false, .accessibility2, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "6") })),
            ("s10-hedge-full-light", 393, 1900, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "6") })),
            ("s10-raw-full-light", 393, 1550, false, .large, AnyView(NavigationStack { ProposalDetailScreen(store: baseStore, proposalIndex: "7", initialInstructionMode: .raw) })),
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
