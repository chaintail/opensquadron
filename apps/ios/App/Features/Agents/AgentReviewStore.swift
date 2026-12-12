import ChainCore
import Combine
import Foundation

struct AgentDestination: Equatable {
    let multisig: String?
    let index: String?
    let creator: String?
    let run: String?

    init(_ args: RouteArgs) {
        multisig = args.optional("multisig")
        index = args.optional("index")
        creator = args.optional("creator")
        run = args.optional("runId")
    }

    func permits(_ context: AlertContext) -> Bool {
        guard multisig == nil || multisig == context.scope.multisig else { return false }
        if let index {
            guard multisig != nil, index != "0", ByteCodec.isValidU64(index), run == nil else { return false }
        }
        if let creator, index == nil || !AlertScope.address(creator) { return false }
        if let run, multisig == nil || !AgentText.runID(run) { return false }
        return true
    }
}

struct AgentSnapshot: Equatable {
    let context: AlertContext
    let profile: AgentProfile
    let roster: AgentRoster
    let policy: PolicyRead
    let readAt: Date

    var mask: UInt8? { roster.permissions[profile.key] }
    var proposeOnly: Bool { mask == 1 && profile.state != .notMember }
}

struct AgentPauseReview: Identifiable, Equatable {
    let id = UUID()
    let grant: AdvisoryGrant
    let key: String
    let state: AgentProfile.State
}

enum AgentSheet: Identifiable {
    case run(AgentRun)
    case briefing(Briefing)

    var id: String {
        switch self {
        case .run(let row): return "run:" + row.id
        case .briefing(let row): return "briefing:" + row.id
        }
    }
}

@MainActor
final class AgentReviewStore: ObservableObject {
    typealias Verify = @Sendable (AlertContext, String, AgentRun) async throws -> AgentProposalEvidence
    typealias Roster = @Sendable (AlertContext) async throws -> AgentRoster

    @Published private(set) var snapshot: AgentSnapshot?
    @Published private(set) var grant: AdvisoryGrant?
    @Published private(set) var runs: [AgentRun] = []
    @Published private(set) var briefings: [Briefing] = []
    @Published private(set) var moreRuns = false
    @Published private(set) var moreBriefings = false
    @Published private(set) var busy = false
    @Published private(set) var issue: AgentIssue?
    @Published private(set) var runIssue: AgentIssue?
    @Published private(set) var briefingIssue: AgentIssue?
    @Published private(set) var detail: AgentSheet?
    @Published private(set) var detailIssue: AgentIssue?
    @Published private(set) var evidence: AgentProposalEvidence?
    @Published private(set) var pauseReview: AgentPauseReview?

    private let api: AgentAPI
    private let access: AdvisoryAccess
    private let references: AgentPolicyReferences
    private let current: @MainActor () -> AlertContext?
    private let roster: Roster
    private let verify: Verify
    private let proposalRead: @Sendable (AlertContext, String) async throws -> Void
    private var job: Task<Void, Never>?
    private var generation = UUID()
    private var destination = AgentDestination(.none)

    init(
        api: AgentAPI = AgentAPI(), access: AdvisoryAccess? = nil, references: AgentPolicyReferences? = nil,
        current: @escaping @MainActor () -> AlertContext? = { AlertContext.current() },
        roster: @escaping Roster = { try await AgentRoster.read($0) },
        verify: @escaping Verify = { context, key, run in
            guard let proposal = run.proposal, let plan = run.selected?.plan else { throw AgentIssue.history }
            let rpc = try LiveChainComposition.makeRpcClient(settings: context.settings)
            return try await AgentProposalEvidence.read(
                rpc: rpc, multisig: context.scope.multisig, member: context.scope.member, agent: key,
                index: proposal.index.value, runID: run.id, signature: proposal.sig.value, plan: plan
            )
        },
        proposalRead: @escaping @Sendable (AlertContext, String) async throws -> Void = {
            try await MemberAlertVerification.read($0, requireMember: true, index: $1)
        }
    ) {
        self.api = api
        self.access = access ?? .shared
        self.references = references ?? .shared
        self.current = current
        self.roster = roster
        self.verify = verify
        self.proposalRead = proposalRead
    }

    func close() {
        cancel()
        snapshot = nil
        grant = nil
        runs = []
        briefings = []
        moreRuns = false
        moreBriefings = false
        runIssue = nil
        briefingIssue = nil
        issue = nil
        pauseReview = nil
        detail = nil
        detailIssue = nil
        evidence = nil
    }

    func refresh(_ context: AlertContext, destination: AgentDestination) {
        close()
        self.destination = destination
        guard destination.permits(context) else { issue = .scope; return }
        guard context.trusted else { issue = .origin; return }
        let handle = access.grant
        launch(context, grant: handle) { id in
            let directory = try await self.directory(context, id: id)
            self.snapshot = directory
            guard let handle else { return }
            _ = try self.session(handle, id: id)
            self.grant = handle
            try await self.loadRuns(handle, id: id, before: nil)
            try await self.loadBriefings(handle, id: id, before: nil)
            if let run = destination.run {
                try await self.loadRun(run, prior: self.runs.first(where: { $0.id == run }), handle: handle, id: id)
            } else if let index = destination.index, destination.creator == nil || destination.creator == directory.profile.key {
                let matching = self.runs.filter { $0.proposal?.index.value == index }
                if matching.count == 1, let row = matching.first {
                    try await self.loadRun(row.id, prior: row, handle: handle, id: id)
                }
            }
        }
    }

    func page(runs: Bool) {
        guard !busy, let grant, let snapshot else { return }
        launch(snapshot.context, grant: grant) { id in
            try await self.recheck(grant, id: id)
            if runs {
                try await self.loadRuns(grant, id: id, before: self.runs.last?.id)
            } else {
                try await self.loadBriefings(grant, id: id, before: self.briefings.last?.id)
            }
        }
    }

    func openRun(_ runID: String) {
        guard !busy, let grant, let snapshot, AgentText.runID(runID) else { return }
        let prior = runs.first { $0.id == runID }
        launch(snapshot.context, grant: grant) { id in
            try await self.loadRun(runID, prior: prior, handle: grant, id: id)
        }
    }

    func openBriefing(_ briefing: Briefing) {
        guard !busy, let grant, let row = briefings.first(where: { $0 == briefing }),
              (try? access.authorized(grant)) != nil else { return }
        detail = .briefing(row)
        detailIssue = nil
        evidence = nil
    }

    func dismissDetail() {
        if detail != nil { cancel() }
        detail = nil
        detailIssue = nil
        evidence = nil
    }

    func openProposal(_ index: String, route: @escaping (String) -> Void) {
        guard !busy, let grant, let detail, ByteCodec.isValidU64(index), index != "0" else { return }
        switch detail {
        case .run(let run):
            guard let evidence, evidence.runID == run.id, evidence.index == index,
                  evidence.multisig == grant.context.scope.multisig else { return }
        case .briefing(let row):
            guard row.pending.contains(where: { item in
                guard case .proposal(let link) = item.link else { return false }
                return item.transactionIndex.value == index && link.transactionIndex.value == index
            }) else { return }
        }
        launch(grant.context, grant: grant) { id in
            try await self.proposalRead(grant.context, index)
            _ = try self.session(grant, id: id)
            guard self.detail?.id == detail.id else { throw AgentIssue.changed }
            self.detail = nil
            route("proposal/\(grant.context.scope.multisig)/\(index)")
        }
    }

    func preparePause() {
        guard !busy, let grant, let snapshot, grant.context == snapshot.context,
              snapshot.profile.state != .paused, (try? access.authorized(grant)) != nil else { return }
        pauseReview = AgentPauseReview(grant: grant, key: snapshot.profile.key, state: snapshot.profile.state)
    }

    func cancelPause() { pauseReview = nil }

    func confirmPause(_ selected: AgentPauseReview) {
        guard !busy, let review = pauseReview, review == selected else { return }
        pauseReview = nil
        let handle = review.grant, context = handle.context
        launch(context, grant: handle) { id in
            let current = try await self.api.profile(context)
            _ = try self.session(handle, id: id)
            guard current.key == review.key, current.state == review.state else { throw AgentIssue.changed }
            let roster = try await self.roster(context)
            let session = try self.session(handle, id: id)
            guard roster.scope == context.scope, roster.permissions[context.scope.member] != nil
            else { throw AgentIssue.membership }
            // A bad agent role or unavailable policy must never prevent a human
            // member from stopping the service. No change to chain permissions.
            let reply: AgentProfile
            do { reply = try await self.api.pause(context, key: current.key, session: session) }
            catch {
                let failure = AgentIssue.from(error)
                if failure == .session || failure == .membership { throw failure }
                throw AgentIssue.pausedUnknown
            }
            _ = try self.session(handle, id: id)
            let policy = await self.api.policy(context, profile: reply, roster: roster)
            _ = try self.session(handle, id: id)
            self.snapshot = AgentSnapshot(
                context: context, profile: reply, roster: roster,
                policy: self.references.check(policy, scope: context.scope), readAt: Date()
            )
        }
    }

    func settle() async { await job?.value }

    private func directory(_ context: AlertContext, id: UUID) async throws -> AgentSnapshot {
        let roster = try await self.roster(context)
        try check(context, id: id)
        guard roster.scope == context.scope, roster.permissions[context.scope.member] != nil
        else { throw AgentIssue.membership }
        let profile = try await api.profile(context)
        try check(context, id: id)
        let policy = await api.policy(context, profile: profile, roster: roster)
        try check(context, id: id)
        return AgentSnapshot(context: context, profile: profile, roster: roster,
                             policy: references.check(policy, scope: context.scope), readAt: Date())
    }

    private func recheck(_ handle: AdvisoryGrant, id: UUID) async throws {
        let context = handle.context
        _ = try session(handle, id: id)
        let directory = try await self.directory(context, id: id)
        _ = try session(handle, id: id)
        guard directory.profile.key == snapshot?.profile.key else { throw AgentIssue.changed }
        snapshot = directory
    }

    private func loadRuns(_ handle: AdvisoryGrant, id: UUID, before: String?) async throws {
        do {
            let rows = try await api.runs(handle.context, session: session(handle, id: id), before: before)
            _ = try session(handle, id: id)
            guard Set(runs.map(\.id)).isDisjoint(with: rows.map(\.id)) else { throw AgentIssue.malformed }
            runs.append(contentsOf: rows)
            moreRuns = rows.count == AgentAPI.runCount
            runIssue = nil
        } catch {
            _ = try session(handle, id: id)
            let issue = AgentIssue.from(error)
            if issue == .membership || issue == .session { throw issue }
            runIssue = issue
        }
    }

    private func loadBriefings(_ handle: AdvisoryGrant, id: UUID, before: String?) async throws {
        do {
            let rows = try await api.briefings(handle.context, session: session(handle, id: id), before: before)
            _ = try session(handle, id: id)
            guard Set(briefings.map(\.id)).isDisjoint(with: rows.map(\.id)) else { throw AgentIssue.malformed }
            briefings.append(contentsOf: rows)
            moreBriefings = rows.count == AgentAPI.briefingCount
            briefingIssue = nil
        } catch {
            _ = try session(handle, id: id)
            let issue = AgentIssue.from(error)
            if issue == .membership || issue == .session { throw issue }
            briefingIssue = issue
        }
    }

    private func loadRun(_ runID: String, prior: AgentRun?, handle: AdvisoryGrant, id: UUID) async throws {
        try await recheck(handle, id: id)
        let run = try await api.run(runID, context: handle.context, session: session(handle, id: id))
        _ = try session(handle, id: id)
        guard prior == nil || run == prior, let snapshot else { throw AgentIssue.changed }
        evidence = nil
        detailIssue = nil
        detail = .run(run)
        guard let proposal = run.proposal else { return }
        guard snapshot.proposeOnly, destination.creator == nil || destination.creator == snapshot.profile.key,
              destination.index == nil || destination.index == proposal.index.value
        else { detailIssue = .history; return }
        let proof: AgentProposalEvidence
        do { proof = try await verify(handle.context, snapshot.profile.key, run) }
        catch {
            _ = try session(handle, id: id)
            detailIssue = .history
            return
        }
        _ = try session(handle, id: id)
        try await recheck(handle, id: id)
        guard self.snapshot?.proposeOnly == true, proof.runID == runID,
              proof.multisig == handle.context.scope.multisig, proof.index == proposal.index.value,
              proof.signature == proposal.sig.value, proof.agent == snapshot.profile.key else { throw AgentIssue.history }
        evidence = proof
    }

    private func cancel() {
        generation = UUID()
        job?.cancel()
        job = nil
        busy = false
    }

    private func check(_ context: AlertContext, id: UUID) throws {
        try Task.checkCancellation()
        guard id == generation, access.active, access.context == context, current() == context,
              context.trusted, destination.permits(context) else { throw AgentIssue.changed }
    }

    private func session(_ handle: AdvisoryGrant, id: UUID) throws -> MemberAlertSession {
        try check(handle.context, id: id)
        return try access.authorized(handle)
    }

    private func launch(
        _ context: AlertContext, grant handle: AdvisoryGrant?, work: @escaping @MainActor (UUID) async throws -> Void
    ) {
        cancel()
        let id = generation
        busy = true
        issue = nil
        job = Task {
            do {
                try check(context, id: id)
                if let handle { _ = try session(handle, id: id) }
                try await work(id)
                try check(context, id: id)
                if let handle { _ = try session(handle, id: id) }
            } catch {
                guard id == generation else { return }
                let failure = AgentIssue.from(error)
                if failure == .membership || failure == .session || failure == .changed ||
                    failure == .verification || failure == .pausedUnknown {
                    close()
                    if failure == .membership { access.end(.notMember) }
                    if failure == .session { access.end(.expired) }
                }
                if detail != nil { detailIssue = failure } else { issue = failure }
            }
            if id == generation {
                busy = false
                job = nil
            }
        }
    }
}
