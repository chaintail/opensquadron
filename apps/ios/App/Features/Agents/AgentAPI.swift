import ChainCore
import Foundation

/// Only these fixed routes can receive an advisory session. All public reads,
/// including intelligence, use no bearer. The sole mutation is a pure pause.
struct AgentAPI: Sendable {
    enum Endpoint: Equatable {
        case profile, policy, pause
        case runs(before: String?), run(String), briefings(before: String?)
        case findings(index: String, execution: Bool)

        var needsSession: Bool {
            switch self {
            case .profile, .policy, .findings: return false
            case .pause, .runs, .run, .briefings: return true
            }
        }

        func path() throws -> String {
            switch self {
            case .profile, .pause: return "/agent"
            case .policy: return "/policy"
            case .runs(let before):
                guard before.map(AgentText.runID) ?? true else { throw AgentIssue.malformed }
                return "/agent/runs?limit=\(AgentAPI.runCount)" + (before.map { "&before=" + $0 } ?? "")
            case .briefings(let before):
                guard before.map(AgentText.briefingID) ?? true else { throw AgentIssue.malformed }
                return "/agent/briefings?limit=\(AgentAPI.briefingCount)" + (before.map { "&before=" + $0 } ?? "")
            case .run(let id):
                guard AgentText.runID(id) else { throw AgentIssue.malformed }
                return "/agent/runs/" + id
            case .findings(let index, let execution):
                guard ByteCodec.isValidU64(index), index != "0" else { throw AgentIssue.malformed }
                return "/proposals/\(index)/intel?scope=" + (execution ? "execute" : "innerAsVault") + "&toleranceBps=50"
            }
        }
    }

    static let runCount = 10
    static let briefingCount = 5
    private let transport: MemberAlertAPI.Transport
    private let now: @Sendable () -> Int64

    init(
        transport: @escaping MemberAlertAPI.Transport = { try await MemberAlertAPI.send($0, maxBytes: 1_048_576) },
        now: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) }
    ) {
        self.transport = transport
        self.now = now
    }

    static func dashboard(_ context: AlertContext) -> URL? {
        guard context.trusted else { return nil }
        return URL(string: MemberAlertSignIn.appOrigin + "/s/" + context.scope.multisig + "/agents")
    }

    private func fetch(
        _ endpoint: Endpoint, context: AlertContext, session: MemberAlertSession? = nil
    ) async throws -> JSONValue {
        guard context.trusted, endpoint.needsSession == (session != nil) else { throw AgentIssue.origin }
        let path = try endpoint.path()
        let root = MemberAlertSignIn.apiOrigin + "/v1/squadrons/" + context.scope.multisig
        guard let url = URL(string: root + path), url.absoluteString == root + path else { throw AgentIssue.origin }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        request.httpMethod = "GET"
        if endpoint == .pause {
            request.httpMethod = "PATCH"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = StrictJSON.encodeData(.object(["paused": .bool(true)]))
        }
        if let session {
            guard session.matches(context, now: now(), purpose: .advisory) else { throw AgentIssue.session }
            request.setValue("Bearer " + session.token, forHTTPHeaderField: "Authorization")
        }
        let response: (Int, Data)
        try Task.checkCancellation()
        do { response = try await transport(request) }
        catch { throw AgentIssue.offline }
        try Task.checkCancellation()
        if let session, !session.matches(context, now: now(), purpose: .advisory) { throw AgentIssue.session }
        let (status, body) = response
        guard body.count <= 1_048_576 else { throw AgentIssue.malformed }
        if status != 200 {
            let code = (try? StrictJSON.parse(body))?["error"]?["code"]?.stringValue
            switch (status, code) {
            case (401, _): throw AgentIssue.session
            case (403, _): throw AgentIssue.membership
            case (404, "AGENT_NOT_OFFERED"): throw AgentIssue.unavailable
            case (404, "AGENT_NOT_FOUND") where endpoint == .profile: throw AgentIssue.missing
            case (404, "POLICY_NOT_FOUND") where endpoint == .policy: return .null
            case (422, "UNSUPPORTED_PROPOSAL"): throw AgentIssue.unsupported
            case (429, _): throw AgentIssue.rate
            case (500..., _): throw AgentIssue.offline
            default: throw AgentIssue.rejected
            }
        }
        let value = try StrictJSON.parse(body)
        guard value != .null else { throw AgentIssue.malformed }
        return value
    }

    func profile(_ context: AlertContext) async throws -> AgentProfile {
        let raw = try await fetch(.profile, context: context)
        return try AgentProfile.parse(raw, scope: context.scope, now: now())
    }

    func policy(_ context: AlertContext, profile: AgentProfile, roster: AgentRoster) async -> PolicyRead {
        do {
            let raw = try await fetch(.policy, context: context)
            if raw == .null {
                let state = profile.policyApproval?.state
                guard profile.policySummary?.activePolicyHash == nil, profile.policySummary?.activeVersion == nil,
                      state == nil || state == "noPolicy" || state == "waitingForSignatures" else { return .unverified }
                return .absent
            }
            return .active(try AgentPolicy.verified(raw, profile: profile, roster: roster))
        } catch { return .unverified }
    }

    func pause(_ context: AlertContext, key: String, session: MemberAlertSession) async throws -> AgentProfile {
        let raw = try await fetch(.pause, context: context, session: session)
        let reply = try AgentProfile.parse(raw, scope: context.scope, now: now())
        guard reply.key == key, reply.state == .paused else { throw AgentIssue.pausedUnknown }
        return reply
    }

    func runs(_ context: AlertContext, session: MemberAlertSession, before: String?) async throws -> [AgentRun] {
        let raw = try await fetch(.runs(before: before), context: context, session: session)
        guard let list = raw.arrayValue, list.count <= Self.runCount else { throw AgentIssue.malformed }
        let result = try list.map { try AgentRun.parse($0, scope: context.scope, now: now()) }
        guard Set(result.map(\.id)).count == result.count, !result.contains(where: { $0.id == before })
        else { throw AgentIssue.malformed }
        return result
    }

    func run(_ id: String, context: AlertContext, session: MemberAlertSession) async throws -> AgentRun {
        let raw = try await fetch(.run(id), context: context, session: session)
        let result = try AgentRun.parse(raw, scope: context.scope, now: now())
        guard result.id == id else { throw AgentIssue.malformed }
        return result
    }

    func briefings(_ context: AlertContext, session: MemberAlertSession, before: String?) async throws -> [Briefing] {
        let raw = try await fetch(.briefings(before: before), context: context, session: session)
        guard let list = raw.arrayValue, list.count <= Self.briefingCount else { throw AgentIssue.malformed }
        try ContractJson.validate(shape: "Briefing[]", value: raw)
        let result = try JSONDecoder().decode([Briefing].self, from: StrictJSON.encodeData(raw))
        guard Set(result.map(\.id)).count == result.count, result.allSatisfy({ row in
            row.multisig.value == context.scope.multisig && AgentText.briefingID(row.id) &&
                row.id != before && row.at > 0 && row.at <= now() && (row.previousAt ?? 0) < row.at &&
                (row.runId.map(AgentText.runID) ?? true)
        }) else { throw AgentIssue.malformed }
        return result
    }

    func findings(_ context: AlertContext, index: String, execution: Bool) async throws -> [Finding] {
        let raw = try await fetch(.findings(index: index, execution: execution), context: context)
        guard let list = raw.arrayValue, (1...128).contains(list.count) else { throw AgentIssue.malformed }
        try ContractJson.validate(shape: "Finding[]", value: raw)
        let rows = try JSONDecoder().decode([Finding].self, from: StrictJSON.encodeData(raw))
        guard rows.allSatisfy({ !$0.title.isEmpty && !$0.check.isEmpty && $0.sources.count <= 128 })
        else { throw AgentIssue.malformed }
        return rows
    }
}
