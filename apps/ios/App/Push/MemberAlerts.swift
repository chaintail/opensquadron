import ChainCore
import Foundation

/// Everything in the signed-in session is scoped to the pinned Mainnet app and API.
struct AlertScope: Equatable, Hashable, Sendable {
    let member: String
    let multisig: String

    init?(member: String, multisig: String) {
        guard Self.address(member), Self.address(multisig) else { return nil }
        self.member = member
        self.multisig = multisig
    }

    static func address(_ value: String) -> Bool {
        guard (32...44).contains(value.utf8.count), let bytes = try? Base58.decode(value)
        else { return false }
        return bytes.count == 32 && Base58.encode(bytes) == value
    }

    var key: String {
        let binding = [MemberAlertSignIn.appOrigin, MemberAlertSignIn.apiOrigin, "mainnet", "apns", member, multisig]
        return ByteCodec.sha256Hex(Data(binding.joined(separator: "/").utf8))
    }
}

struct AlertContext: Equatable, Sendable {
    let scope: AlertScope
    let wallet: WalletApp
    let settings: AppSettings

    @MainActor static func current() -> AlertContext? {
        guard case .wallet(let wallet, let member) = IdentityStore.shared.mode,
              DeeplinkWalletManager.shared.currentSession == WalletSession(wallet: wallet, publicKey: member),
              let multisig = SquadronsStore.shared.currentMultisig,
              let scope = AlertScope(member: member, multisig: multisig) else { return nil }
        return AlertContext(scope: scope, wallet: wallet, settings: SettingsStore.shared.settings)
    }

    var trusted: Bool {
        settings.serverUrl == MemberAlertSignIn.apiOrigin && settings.networkDisplayName == "Mainnet"
    }
}

enum MemberAlertError: Error, Equatable {
    case unavailable, permission, capability, invalid, changed, notMember, verification, server, offline, expired, storage, owned, rejected
}

/// Apple's opaque bytes can vary in length. The raw token is never put in the journal.
struct AppleAlertToken: Equatable, Sendable {
    let target: String
    var digest: String { ByteCodec.sha256Hex(Data(target.utf8)) }

    init?(_ data: Data) {
        guard (1...512).contains(data.count) else { return nil }
        target = data.map { String(format: "%02x", $0) }.joined()
    }
}

/// Ignore all external URLs and refuse to display a foreground alert with arbitrary content.
/// Only an exact string representation of an unsigned 64-bit integer survives the handoff.
struct MemberAlert: Equatable, Sendable {
    let event: PushType
    let multisig: String
    let index: String?

    init?(_ payload: [AnyHashable: Any]) {
        guard payload.count == 2, let aps = payload["aps"] as? [String: Any], aps.count == 1,
              let text = aps["alert"] as? [String: String], text == [
                  "title": "OpenSquadron", "body": "Open the app to review an update.",
              ],
              let fields = payload["osq"] as? [String: String],
              Set(fields.keys).isSubset(of: ["type", "multisig", "index"]),
              let raw = fields["type"], let event = PushType(rawValue: raw),
              let multisig = fields["multisig"], AlertScope.address(multisig)
        else { return nil }
        let index = fields["index"]
        if let value = index {
            guard value.utf8.count <= 20, let number = UInt64(value), String(number) == value else { return nil }
        }
        self.multisig = multisig
        self.event = event
        self.index = index
    }

    var link: URL? {
        guard let index else { return nil }
        return URL(string: "opensquadron://s/\(multisig)/p/\(index)")
    }
}

/// A missing registration id records a request whose outcome is unknown. Before posting
/// a replacement token or disabling delivery, retain every earlier revocation handle.
struct AlertRegistration: Codable, Equatable, Sendable {
    struct Target: Codable, Equatable, Sendable {
        var id: UUID?
        var events: Set<PushType>
    }

    var desired = Set<PushType>()
    var targets: [String: Target] = [:]
    var empty: Bool { desired.isEmpty && targets.isEmpty }
    var confirmed: Bool {
        guard !desired.isEmpty, targets.count == 1, let target = targets.values.first else { return false }
        return target.id != nil && target.events == desired
    }

    func accepts(_ alert: MemberAlert, in scope: AlertScope) -> Bool {
        scope.multisig == alert.multisig && desired.contains(alert.event) &&
            targets.values.contains { $0.id != nil && $0.events.contains(alert.event) }
    }

    func needsUpload(_ token: AppleAlertToken) -> Bool {
        guard !desired.isEmpty else { return false }
        guard let target = targets[token.digest] else { return true }
        return target.id == nil || target.events != desired
    }

    mutating func prepareUpload(_ token: AppleAlertToken) {
        targets[token.digest] = Target(id: targets[token.digest]?.id, events: [])
    }

    mutating func completeUpload(_ token: AppleAlertToken, id: UUID) {
        targets[token.digest] = Target(id: id, events: desired)
    }
}

/// Atomic, data-protected per-member journals. Never save signatures, server sessions,
/// push tokens, payload text or URLs. Exclude local consent from device migration.
struct AlertJournal: Sendable {
    let directory: URL?

    init(directory: URL? = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
        .first?.appendingPathComponent("OpenSquadron/MemberAlerts", isDirectory: true)) {
        self.directory = directory
    }

    func read(_ scope: AlertScope) throws -> AlertRegistration {
        guard let file = directory?.appendingPathComponent(scope.key) else { throw MemberAlertError.storage }
        do {
            let record = try JSONDecoder().decode(AlertRegistration.self, from: Data(contentsOf: file))
            for digest in record.targets.keys {
                guard Self.validDigest(digest) else { throw MemberAlertError.storage }
            }
            return record
        } catch let problem as CocoaError where problem.code == .fileReadNoSuchFile {
            return AlertRegistration()
        } catch {
            throw MemberAlertError.storage
        }
    }

    static func validDigest(_ digest: String) -> Bool {
        digest.utf8.count == 64 && digest.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    func write(_ value: AlertRegistration, scope: AlertScope) throws {
        guard var directory else { throw MemberAlertError.storage }
        do {
            let file = directory.appendingPathComponent(scope.key)
            if value.empty {
                do { try FileManager.default.removeItem(at: file) }
                catch let problem as CocoaError where problem.code == .fileNoSuchFile { return }
                return
            }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try directory.setResourceValues(flags)
            try JSONEncoder().encode(value).write(to: file, options: [.atomic, .completeFileProtection])
        } catch {
            throw MemberAlertError.storage
        }
    }
}

/// A notification supplies only a lookup key. Both the membership and actual proposal
/// account are verified before opening S10, which performs its own normal chain read.
enum MemberAlertVerification {
    static func read(_ context: AlertContext, requireMember: Bool, index: String?) async throws {
        do {
            let rpc = try LiveChainComposition.makeRpcClient(settings: context.settings)
            try await rpc.verifyMainnet()
            let scope = context.scope
            var keys = [scope.multisig]
            if let index {
                keys.append(try SquadsPda.proposal(multisig: scope.multisig, index: index).address)
            }
            let verified = try await rpc.readVerified(keys)
            guard verified.accounts.count == keys.count else { throw MemberAlertError.verification }
            if let account = verified.accounts.first ?? nil {
                let multisig = try SquadsAccounts.decodeVerifiedMultisig(account)
                guard account.address == scope.multisig else { throw MemberAlertError.verification }
                if requireMember && !multisig.members.contains(where: { $0.key == scope.member }) {
                    throw MemberAlertError.notMember
                }
            } else if requireMember {
                throw MemberAlertError.notMember
            }
            if let index {
                guard let proposal = verified.accounts[1] else { throw MemberAlertError.verification }
                _ = try SquadsAccounts.decodeVerifiedProposal(proposal, multisig: scope.multisig, index: index)
            }
        } catch let error as MemberAlertError { throw error }
        catch { throw MemberAlertError.verification }
    }
}
