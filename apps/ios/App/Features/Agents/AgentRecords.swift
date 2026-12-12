import ChainCore
import Foundation

enum AgentIssue: Error, Equatable, LocalizedError {
    case origin, membership, unavailable, missing, verification, session, rejected, malformed
    case policy, changed, offline, rate, pausedUnknown, history, scope, unsupported

    var errorDescription: String? {
        switch self {
        case .origin: return "Agent services require Mainnet and api.opensquadron.com. Check your connection in Settings."
        case .membership: return "This wallet isn’t a current member of the squadron."
        case .unavailable: return "The hosted agent isn’t available for this squadron."
        case .missing: return "No agent is set up for this squadron."
        case .verification: return "Couldn’t verify membership with both Mainnet providers. Refresh to try again."
        case .session: return "Private access ended. Confirm your identity again to continue."
        case .rejected: return "The service couldn’t confirm this request. Refresh to check the latest state."
        case .malformed: return "The service returned an unexpected record. Refresh to try again."
        case .policy: return "Couldn’t verify the policy and signer against the current voting members."
        case .changed: return "The wallet, squadron or agent changed. Review the latest state."
        case .offline: return "Couldn’t reach the service. Check your connection and try again."
        case .rate: return "The service is busy. Try again in a moment."
        case .pausedUnknown: return "The pause may have reached the service. Refresh to check before trying again."
        case .history: return "Couldn’t match the creation, instructions and current agent on both Mainnet providers."
        case .scope: return "Open this request from the original squadron."
        case .unsupported: return "The service doesn’t support this type of proposal."
        }
    }

    static func from(_ error: Error) -> Self {
        if let issue = error as? Self { return issue }
        if let error = error as? MemberAlertError {
            switch error {
            case .notMember: return .membership
            case .verification: return .verification
            case .changed: return .changed
            case .expired: return .session
            case .offline: return .offline
            default: return .rejected
            }
        }
        return .malformed
    }
}

enum AgentText {
    static func matches(_ value: String, _ pattern: String) -> Bool {
        value.utf8.count <= 256 && value.range(of: "\\A(?:\(pattern))\\z", options: .regularExpression) != nil
    }

    static func runID(_ value: String) -> Bool { matches(value, "[A-Za-z0-9][A-Za-z0-9_-]{0,63}") }
    static func briefingID(_ value: String) -> Bool { matches(value, "[A-Za-z0-9][A-Za-z0-9._:-]{0,63}") }
    static func digest(_ value: String) -> Bool { matches(value, "[a-f0-9]{64}") }

    /// Treat service prose as plain text. Strip invisible directional controls,
    /// bound large messages and never render automatic links or Markdown.
    static func display(_ value: String) -> String {
        let space: Unicode.Scalar = " "
        return String(String.UnicodeScalarView(value.unicodeScalars.prefix(1_000).map { scalar in
            CharacterSet.controlCharacters.contains(scalar) ||
                (0x202A...0x202E).contains(scalar.value) || (0x2066...0x2069).contains(scalar.value) ? space : scalar
        })).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func short(_ key: String) -> String {
        key.count > 16 ? "\(key.prefix(6))…\(key.suffix(6))" : key
    }
}

struct AgentProfile: Equatable, Decodable, Sendable {
    enum State: String, Decodable, Sendable { case active, paused, notMember }
    struct Approval: Equatable, Decodable, Sendable {
        let state: String
        let version: Int64?
        let policyHash: String?
        let threshold: Int?
        let validSignatures: Int?
        let remainingSignatures: Int?
        let signers: [String]?
    }
    struct Summary: Equatable, Decodable, Sendable {
        let activeVersion: Int64?
        let activePolicyHash: String?
        let pendingVersion: Int64?
        let pendingRemainingSignatures: Int?
    }
    let multisig: String
    let key: String
    let label: String
    let state: State
    let duties: [String]
    let mode: String
    let provider: String
    let model: String?
    let lastRunId: String?
    let lastRunAt: Int64?
    let proposalsCreated: Int64
    let rentLamports: U64
    let createdAt: Int64
    let policyApproval: Approval?
    let policySummary: Summary?

    static func parse(_ value: JSONValue, scope: AlertScope, now: Int64) throws -> Self {
        let view = try JSONDecoder().decode(Self.self, from: StrictJSON.encodeData(value))
        guard view.multisig == scope.multisig, SigningWalletKey.isValid(view.key), view.key != scope.member,
              (1...64).contains(view.label.utf16.count), !AgentText.display(view.label).isEmpty,
              Set(view.duties).isSubset(of: ["watch", "audit", "briefing"]),
              Set(view.duties).count == view.duties.count, ["model", "rule"].contains(view.mode),
              ["none", "openai-compatible", "anthropic"].contains(view.provider),
              view.lastRunId.map(AgentText.runID) ?? true, view.proposalsCreated >= 0,
              view.createdAt > 0, view.createdAt <= now, view.lastRunAt.map({ $0 > 0 && $0 <= now }) ?? true
        else { throw AgentIssue.malformed }
        return view
    }
}

struct AgentRun: Equatable, Decodable, Sendable, Identifiable {
    struct Input: Equatable, Decodable, Sendable {
        let name: String
        let value: String
        let source: Source
        let observedAt: Int64
        let sourceAt: Int64?
        let slot: Int64?
        let stale: Bool
        let endpoint: String?
    }
    struct Evaluation: Equatable, Decodable, Sendable {
        let rule: String
        let state: String
        let current: Exact
        let limit: Exact
        let onChain: Bool
    }
    struct Option: Equatable, Decodable, Sendable {
        let id: String
        let summary: String
        let plan: InnerPlan
        let effect: [String: Exact]
    }
    struct Choice: Equatable, Decodable, Sendable {
        let id: String
        let by: String
        let reason: String
        let model: String?
    }
    struct Proposal: Equatable, Decodable, Sendable {
        let index: U64
        let sig: Sig
    }
    enum Status: String, Decodable, Sendable {
        case proposed, advised, error
        case refused = "refused-by-guard"
    }
    let runId: String
    let multisig: String
    let trigger: String
    let at: Int64
    let policyHash: String
    let inputsHash: String
    let inputs: [Input]
    let evaluations: [Evaluation]
    let options: [Option]
    let chosen: Choice?
    let proposal: Proposal?
    let status: Status
    let error: String?

    var id: String { runId }
    var selected: Option? { options.first { $0.id == chosen?.id } }

    static func parse(_ value: JSONValue, scope: AlertScope, now: Int64) throws -> Self {
        let run = try JSONDecoder().decode(Self.self, from: StrictJSON.encodeData(value))
        guard run.multisig == scope.multisig, AgentText.runID(run.runId), run.at > 0, run.at <= now,
              AgentText.digest(run.policyHash), AgentText.digest(run.inputsHash),
              (1...128).contains(run.trigger.utf16.count),
              run.inputs.count <= 2_048, run.evaluations.count <= 1_024, run.options.count <= 64,
              let inputs = value["inputs"], ByteCodec.sha256Hex(StrictJSON.encodeData(inputs)) == run.inputsHash,
              let sourceOptions = value["options"]?.arrayValue, sourceOptions.count == run.options.count,
              Set(run.options.map(\.id)).count == run.options.count,
              run.inputs.allSatisfy({ (1...128).contains($0.name.utf16.count) && $0.observedAt >= 0 &&
                  $0.observedAt <= now && ($0.sourceAt ?? 0) >= 0 && ($0.sourceAt ?? 0) <= now }),
              run.evaluations.allSatisfy({ ["breach", "pass"].contains($0.state) && !$0.rule.isEmpty }),
              (run.status == .proposed) == (run.proposal != nil) else { throw AgentIssue.malformed }
        for (raw, option) in zip(sourceOptions, run.options) {
            guard AgentText.matches(option.id, "[a-z0-9][a-z0-9._-]{0,63}"),
                  (1...280).contains(option.summary.utf16.count), let plan = raw["plan"]
            else { throw AgentIssue.malformed }
            try ContractJson.validate(shape: "InnerPlan", value: plan)
        }
        if let chosen = run.chosen {
            guard ["rule", "model"].contains(chosen.by), (1...1_000).contains(chosen.reason.utf16.count),
                  run.selected != nil else { throw AgentIssue.malformed }
        }
        if let proposal = run.proposal {
            guard proposal.index.value != "0", run.selected != nil else { throw AgentIssue.malformed }
            _ = try Base58.decodeSignature(proposal.sig.value)
        }
        return run
    }
}
