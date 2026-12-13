import ChainCore
import Foundation
import SwiftUI

enum JupiterMode: Equatable {
    case inventory
    case hedge
    case close(JupiterTarget)

    var title: String {
        switch self {
        case .inventory: return "Vault positions"
        case .hedge: return "Plan SOL hedge"
        case .close(let target): return "Close \(target.symbol) \(target.side.rawValue)"
        }
    }
}

struct PositionTrip: Identifiable {
    let id = UUID()
    let multisig: String
    let mode: JupiterMode
    let vault: UInt8

    init(_ multisig: String, mode: JupiterMode, vault: UInt8 = 0) {
        self.multisig = multisig
        self.mode = mode
        self.vault = vault
    }

    static func website(_ multisig: String) -> URL? {
        guard (try? Base58.decodePublicKey(multisig)) != nil else { return nil }
        var address = URLComponents()
        address.scheme = "https"
        address.host = ShellRegistry.webHost
        address.path = "/s/\(multisig)/positions"
        return address.url
    }
}

extension VenuePosition {
    var closeIssue: String? {
        if collateral == "USDT" { return "USDT-backed shorts are view-only. Check supported routes on the web." }
        if let first = references.first(where: { !$0.executed }) {
            return "Proposal #\(first.id) already concerns this position. Review it before starting a close."
        }
        if let state = row.pending {
            switch state {
            case .pending, .refundPending: return JupiterPositionError.waiting.localizedDescription
            default: break
            }
        }
        if !belongsInTotals { return "No open position was confirmed. Refresh after the keeper processes the request." }
        return nil
    }
}

struct PositionDraft: Equatable {
    var ratio = 0
    var leverageSteps = 0
    var slippage: UInt16 = 50

    var leverage: String {
        Self.leverageLabel(leverageSteps)
    }

    static func leverageLabel(_ steps: Int) -> String {
        "\(steps / 2)" + (steps % 2 == 1 ? ".5" : "") + "×"
    }

    var selected: Bool { (1...100).contains(ratio) && (1...6).contains(leverageSteps) }

    func plan(_ desk: JupiterDesk) throws -> JupiterPlan {
        guard [10, 25, 50, 100].contains(slippage) else { throw JupiterPositionError.band }
        guard desk.target.opening else { return try desk.plan(slippageBps: slippage) }
        guard selected else { throw JupiterPositionError.terms }
        return try desk.plan(slippageBps: slippage, ratio: UInt8(ratio), leverageSteps: UInt8(leverageSteps))
    }

    static func vaultIndex(_ value: String) -> UInt8? {
        guard let index = UInt8(value), value == String(index) else { return nil }
        return index
    }
}

struct JupiterExposure: Equatable {
    let spotUSD: String
    let hedgedUSD: String
    let remainingSOL: String
    let remainingUSDC: String?
    let currentShare: String
    let declines: String
    let rises: String
    let uncoveredDecline: String
    let uncoveredRise: String

    init(_ plan: JupiterPlan) {
        let t = plan.economics
        let spot = ExactMath.multiply(plan.desk.heldSOL, plan.desk.mark)
        spotUSD = spot
        hedgedUSD = t.notionalUSD
        remainingSOL = ExactMath.sum([plan.desk.heldSOL, ExactMath.multiply(t.sizeBase, "-1")])
        currentShare = ExactMath.sharePercent(part: t.notionalUSD, of: spot, places: 2)
        remainingUSDC = plan.sufficientTokens
            ? ExactMath.sum([plan.desk.tokens, ExactMath.multiply(t.collateralUSD, "-1")]) : nil
        let net = ExactMath.sum([spot, ExactMath.multiply(t.notionalUSD, "-1")])
        let charge = ExactMath.multiply(t.tradingFeeUSD, "-1")
        uncoveredDecline = ExactMath.multiply(spot, "-0.2")
        uncoveredRise = ExactMath.multiply(spot, "0.2")
        declines = ExactMath.sum([ExactMath.multiply(net, "-0.2"), charge])
        rises = ExactMath.sum([ExactMath.multiply(net, "0.2"), charge])
    }
}

struct PositionReviewTicket: Identifiable {
    let id = UUID()
    let request: JupiterProposalRequest
    let settings: AppSettings
    let identity: IdentityMode
    let scope: UUID
    let draft: PositionDraft

    init(plan: JupiterPlan, draft: PositionDraft, environment: CreationEnvironment,
         now: Int64, blocked: Bool) throws {
        guard !blocked, environment.multisig == plan.desk.target.multisig,
              case .wallet(_, let creator) = environment.mode,
              plan.isCurrent(now: now), try draft.plan(plan.desk) == plan
        else { throw JupiterPositionError.stale }
        request = try plan.request(creator: creator)
        self.draft = draft
        settings = environment.settings
        identity = environment.mode
        scope = environment.scope
    }

    func matches(_ environment: CreationEnvironment, draft: PositionDraft) -> Bool {
        self.draft == draft && identity == environment.mode && identity.canSign &&
        identity.key == request.creator && environment.multisig == request.multisig &&
        settings == environment.settings && scope == environment.scope
    }
}

struct PositionReadKey: Equatable {
    let mode: JupiterMode
    let index: UInt8?
    let multisig: String
    let settings: AppSettings
    let identity: IdentityMode
    let scope: UUID
    let live: Bool
    let retry: UUID
}

@MainActor
final class PositionCheck: ObservableObject {
    @Published private(set) var inventory: JupiterInventory?
    @Published private(set) var desk: JupiterDesk?
    @Published private(set) var busy = false
    @Published private(set) var issue: String?
    @Published private(set) var conflict: String?
    @Published private(set) var key: PositionReadKey?
    @Published var review: PositionReviewTicket?
    private var generation = UUID()

    func reset() {
        generation = UUID()
        inventory = nil
        desk = nil
        issue = nil
        conflict = nil
        key = nil
        busy = false
    }

    func load(_ request: PositionReadKey, transport: (any RpcTransport)? = nil) async {
        guard review == nil else { return }
        reset()
        guard request.live, let index = request.index else { return }
        let run = generation
        key = request
        busy = true
        defer { if generation == run { busy = false } }
        do {
            let rpc = try LiveChainComposition.makeRpcClient(settings: request.settings, transport: transport)
            let venue = JupiterProposalComposer(rpc: rpc)
            let target: JupiterTarget
            switch request.mode {
            case .inventory:
                let current = try await venue.inventory(multisig: request.multisig, vaultIndex: index)
                guard !Task.isCancelled, generation == run else { return }
                inventory = current
                return
            case .hedge:
                target = try JupiterTarget(multisig: request.multisig, vaultIndex: index)
            case .close(let existing):
                guard existing.multisig == request.multisig, existing.vaultIndex == index, !existing.opening
                else { throw JupiterPositionError.changed }
                target = existing
            }
            let next = try await venue.desk(target)
            guard generation == run, !Task.isCancelled else { return }
            desk = next
            do {
                try await venue.checkOutstanding(next)
            } catch {
                guard generation == run, !Task.isCancelled else { return }
                conflict = ProposalCreationSession.explain(error)
            }
        } catch {
            guard generation == run, !Task.isCancelled else { return }
            issue = ProposalCreationSession.explain(error)
        }
    }

    func begin(_ plan: JupiterPlan, key: PositionReadKey, draft: PositionDraft,
               environment: CreationEnvironment, now: Int64, blocked: Bool) {
        guard review == nil, self.key == key, key.live, !busy, !blocked,
              self.desk == plan.desk, conflict == nil, issue == nil, key.scope == environment.scope,
              key.identity == environment.mode, key.settings == environment.settings else { return }
        do {
            review = try PositionReviewTicket(
                plan: plan, draft: draft, environment: environment, now: now, blocked: blocked
            )
        } catch { issue = ProposalCreationSession.explain(error) }
    }
}
