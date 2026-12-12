import ChainCore
import CryptoKit
import Foundation

/// One current Mainnet roster verified on both configured providers. No
/// service-provided permission, threshold or roster can stand in for it.
struct AgentRoster: Equatable, Sendable {
    let scope: AlertScope
    let threshold: Int
    let permissions: [String: UInt8]
    let slot: UInt64

    static func read(_ context: AlertContext) async throws -> Self {
        guard context.trusted else { throw AgentIssue.origin }
        do {
            let rpc = try LiveChainComposition.makeRpcClient(settings: context.settings)
            try await rpc.verifyMainnet()
            let result = try await rpc.readVerified([context.scope.multisig], commitment: .confirmed)
            guard let account = result.accounts.first ?? nil, account.address == context.scope.multisig,
                  account.slot > 0 else { throw AgentIssue.verification }
            let current = try SquadsAccounts.decodeVerifiedMultisig(account)
            let masks = Dictionary(uniqueKeysWithValues: current.members.map { ($0.key, $0.permissions.mask) })
            guard masks[context.scope.member] != nil else { throw AgentIssue.membership }
            return Self(scope: context.scope, threshold: Int(current.threshold), permissions: masks, slot: account.slot)
        } catch let issue as AgentIssue { throw issue }
        catch { throw AgentIssue.verification }
    }

    func voter(_ key: String, agent: String) -> Bool {
        guard key != agent, let mask = permissions[key], mask & 2 != 0 else { return false }
        return SigningWalletKey.isValid(key)
    }
}

/// /policy exposes only the author's signature. /agent reports the remaining
/// approvals. Never describe that second set as locally checked signatures.
struct AgentPolicy: Codable, Equatable, Sendable {
    struct Limits: Codable, Equatable, Sendable {
        let mayPropose: Bool
        let maxProposalsPerDay: Int
        let actions: [String]
    }
    struct Band: Codable, Equatable, Sendable {
        let symbol: String
        let min: Int
        let max: Int
    }
    let version: Int64
    let hash: String
    let monthlySpendUsd: Exact
    let minRunwayMonths: Int
    let maxSingleAssetPct: Int
    let maxExecutionDiscountBps: Int
    let maxProviderSpreadBps: Int
    let maxPoolImpactBps: Int
    let hedgeBandPct: [Band]
    let maxLeverage: Exact
    let allowedPrograms: [Address]?
    let agent: Limits
    let signedBy: String
    let sig: String

    static func verified(_ value: JSONValue, profile: AgentProfile, roster: AgentRoster) throws -> Self {
        let policy = try JSONDecoder().decode(Self.self, from: StrictJSON.encodeData(value))
        guard var body = value.objectValue, try ContractJson.encodeToValue(policy) == value,
              policy.wellFormed, profile.multisig == roster.scope.multisig,
              roster.voter(policy.signedBy, agent: profile.key) else { throw AgentIssue.policy }
        for key in ["hash", "signedBy", "sig"] { body.removeValue(forKey: key) }
        // Canonical on this bounded, ASCII-keyed shape with safe integer fields.
        let hash = ByteCodec.sha256Hex(StrictJSON.encodeData(.object(body)))
        let text = ["OpenSquadron policy", "multisig: " + profile.multisig,
                    "version: \(policy.version)", "hash: " + hash].joined(separator: "\n")
        let signer = try Curve25519.Signing.PublicKey(rawRepresentation: Base58.decodePublicKey(policy.signedBy))
        guard hash == policy.hash,
              try signer.isValidSignature(Base58.decodeSignature(policy.sig), for: Data(text.utf8)),
              let approval = profile.policyApproval, approval.state == "approved",
              approval.policyHash == hash, approval.version == policy.version,
              approval.threshold == roster.threshold, approval.remainingSignatures == 0,
              let signers = approval.signers, signers.count == approval.validSignatures,
              signers.count >= roster.threshold, Set(signers).count == signers.count,
              signers.contains(policy.signedBy), signers.allSatisfy({ roster.voter($0, agent: profile.key) })
        else { throw AgentIssue.policy }
        if let summary = profile.policySummary {
            guard summary.activePolicyHash == hash, summary.activeVersion == policy.version
            else { throw AgentIssue.policy }
        }
        return policy
    }

    private var wellFormed: Bool {
        guard (1...9_007_199_254_740_990).contains(version), !monthlySpendUsd.value.hasPrefix("-"),
              !maxLeverage.value.hasPrefix("-"), (0...120).contains(minRunwayMonths),
              (1...100).contains(maxSingleAssetPct),
              [maxExecutionDiscountBps, maxProviderSpreadBps, maxPoolImpactBps].allSatisfy({ (0...10_000).contains($0) }),
              (0...100).contains(agent.maxProposalsPerDay),
              Set(agent.actions).isSubset(of: ["swap", "hedge", "alert"]),
              Set(agent.actions).count == agent.actions.count,
              (allowedPrograms ?? []).allSatisfy({ AlertScope.address($0.value) }),
              Set(hedgeBandPct.map(\.symbol)).count == hedgeBandPct.count else { return false }
        return hedgeBandPct.allSatisfy { band in
            band.min >= 0 && band.min <= band.max && band.max <= 100 &&
                AgentText.matches(band.symbol, "[A-Za-z0-9._-]{1,16}")
        }
    }
}

enum PolicyRead: Equatable, Sendable {
    case active(AgentPolicy)
    case absent
    case unverified
    case changed

    var active: AgentPolicy? {
        if case .active(let value) = self { return value }
        return nil
    }
}

/// A rollback warning only. The stored reference can never make a fresh
/// policy read optional. No authorization data or run history is persisted.
@MainActor
final class AgentPolicyReferences {
    static let shared = AgentPolicyReferences()
    private struct Reference: Codable { let version: Int64; let hash: String }
    private var memory: [String: Reference] = [:]
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    func check(_ result: PolicyRead, scope: AlertScope) -> PolicyRead {
        let key = "opensquadron.policy.reference.v1.mainnet." + scope.multisig
        var highest = memory[key]
        if let saved = defaults.data(forKey: key) {
            guard let stored = try? JSONDecoder().decode(Reference.self, from: saved), stored.version > 0,
                  AgentText.digest(stored.hash) else { return .changed }
            if (highest?.version ?? 0) < stored.version { highest = stored }
        }
        guard let policy = result.active else { return highest == nil ? result : .changed }
        guard highest == nil || policy.version > (highest?.version ?? 0) ||
                (policy.version == highest?.version && policy.hash == highest?.hash) else { return .changed }
        let reference = Reference(version: policy.version, hash: policy.hash)
        memory[key] = reference
        if let data = try? JSONEncoder().encode(reference) { defaults.set(data, forKey: key) }
        return result
    }
}
