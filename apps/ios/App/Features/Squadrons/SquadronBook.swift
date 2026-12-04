import ChainCore
import Foundation
import SwiftUI

/// Health state matching S13 severities and S03 shapes (circle, square, diamond).
public enum SquadronHealth: String, Equatable, Sendable {
    case ok
    case warn
    case danger

    public init(contractHealth: SquadronListItemHealth) {
        switch contractHealth.value {
        case "danger": self = .danger
        case "warn": self = .warn
        default: self = .ok
        }
    }

    public init(findings: [Finding]) {
        if findings.contains(where: { $0.verdict == .stop }) {
            self = .danger
        } else if findings.contains(where: { $0.verdict == .review }) {
            self = .warn
        } else {
            self = .ok
        }
    }

    public var symbolName: String {
        switch self {
        case .ok: return "circle.fill"
        case .warn: return "square.fill"
        case .danger: return "diamond.fill"
        }
    }

    public var color: Color {
        switch self {
        case .ok: return .green
        case .warn: return .orange
        case .danger: return .red
        }
    }

    public var accessibleLabel: String {
        switch self {
        case .ok: return "Healthy"
        case .warn: return "Warning"
        case .danger: return "Action required"
        }
    }
}

/// Persisted roster state for this device: added addresses, archived addresses, local names,
/// and the currently opened squadron.
public struct SquadronBook: Codable, Equatable, Sendable {
    public var version: Int
    public var seeded: Bool
    public var added: [String]
    public var archived: [String]
    public var names: [String: String]
    public var current: String?

    public init(
        version: Int = 1,
        seeded: Bool = false,
        added: [String] = [],
        archived: [String] = [],
        names: [String: String] = [:],
        current: String? = nil
    ) {
        self.version = version
        self.seeded = seeded
        self.added = added
        self.archived = archived
        self.names = names
        self.current = current
    }

    public static let empty = SquadronBook()

    public func adding(_ multisig: String) -> SquadronBook {
        var next = self
        next.seeded = true
        if !next.added.contains(multisig) {
            next.added.append(multisig)
        }
        next.archived.removeAll { $0 == multisig }
        return next
    }

    public func archiving(_ multisig: String) -> SquadronBook {
        guard !archived.contains(multisig) else { return self }
        var next = self
        next.archived.append(multisig)
        return next
    }

    public func restoring(_ multisig: String) -> SquadronBook {
        var next = self
        next.archived.removeAll { $0 == multisig }
        return next
    }

    public func renaming(_ multisig: String, to rawName: String) -> SquadronBook {
        var next = self
        let clean = String(rawName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(40))
        if clean.isEmpty {
            next.names.removeValue(forKey: multisig)
        } else {
            next.names[multisig] = clean
        }
        return next
    }

    public func opening(_ multisig: String) -> SquadronBook {
        guard current != multisig else { return self }
        var next = self
        next.current = multisig
        return next
    }

    public func seeding(with listed: [String]) -> SquadronBook {
        guard !seeded else { return self }
        var next = self
        next.seeded = true
        for address in listed where !next.added.contains(address) {
            next.added.append(address)
        }
        return next
    }

    public func roster(listed: [String]) -> (active: [String], archived: [String]) {
        var all: [String] = added
        if !seeded {
            for address in listed where !all.contains(address) {
                all.append(address)
            }
        }
        let active = all.filter { !archived.contains($0) }
        let archivedList = all.filter { archived.contains($0) }
        return (active, archivedList)
    }

    /// Parses a Solana multisig address, an https `/s/<multisig>` link, or `opensquadron://s/<multisig>`.
    public static func parseInput(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if (try? Base58.decodePublicKey(trimmed)) != nil {
            return trimmed
        }
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased() else {
            return nil
        }
        let pathSegments: [String]
        if scheme == "https" || scheme == "http" {
            pathSegments = url.path.split(separator: "/").map(String.init)
        } else if scheme == ShellRoutes.appScheme {
            var segs: [String] = []
            if let host = url.host, !host.isEmpty { segs.append(host) }
            segs.append(contentsOf: url.path.split(separator: "/").map(String.init))
            pathSegments = segs
        } else {
            return nil
        }
        guard pathSegments.count >= 2, pathSegments[0] == "s" else { return nil }
        let candidate = pathSegments[1]
        if pathSegments.count > 2 {
            guard pathSegments.count == 4,
                  (pathSegments[2] == "p" || pathSegments[2] == "proposals"),
                  pathSegments[3].allSatisfy(\.isNumber),
                  !pathSegments[3].isEmpty
            else {
                return nil
            }
        }
        guard (try? Base58.decodePublicKey(candidate)) != nil else { return nil }
        return candidate
    }

    /// Two-letter uppercase initials for the squadron roster tile.
    public static func initials(name: String?, multisig: String) -> String {
        let words = (name ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
        if words.count >= 2, let a = words[0].first, let b = words[1].first {
            return "\(a)\(b)".uppercased()
        }
        let source = words.first ?? multisig
        return String(source.prefix(2)).uppercased()
    }

    /// HTTPS link carried by the S03 QR code.
    public static func link(webHost: String, multisig: String) -> String {
        "https://\(webHost)/s/\(multisig)"
    }
}

/// Display model for one squadron row in S03.
public struct SquadronRowModel: Equatable, Identifiable, Sendable {
    public let multisig: String
    public let name: String?
    public let threshold: Int64
    public let memberCount: Int64
    public let navUsd: String?
    public let pendingCount: Int64
    public let health: SquadronHealth

    public var id: String { multisig }

    public init(
        multisig: String,
        name: String?,
        threshold: Int64,
        memberCount: Int64,
        navUsd: String?,
        pendingCount: Int64,
        health: SquadronHealth
    ) {
        self.multisig = multisig
        self.name = name
        self.threshold = threshold
        self.memberCount = memberCount
        self.navUsd = navUsd
        self.pendingCount = pendingCount
        self.health = health
    }

    public init(item: SquadronListItem, localName: String?) {
        self.multisig = item.multisig.value
        self.name = localName ?? item.name
        self.threshold = item.threshold
        self.memberCount = item.memberCount
        self.navUsd = item.navUsd?.value
        self.pendingCount = item.pendingCount
        self.health = SquadronHealth(contractHealth: item.health)
    }

    public var displayName: String {
        name ?? KitTime.shortKey(multisig)
    }

    public var isUnnamed: Bool {
        name == nil
    }

    public var thresholdText: String {
        "\(threshold) of \(memberCount)"
    }
}

/// Verified preview of a squadron read from both RPC endpoints before adding to the roster.
public struct SquadronPreview: Equatable, Sendable {
    public let multisig: String
    public let name: String?
    public let threshold: Int
    public let memberCount: Int
    public let vaultCount: Int

    public init(multisig: String, name: String? = nil, threshold: Int, memberCount: Int, vaultCount: Int) {
        self.multisig = multisig
        self.name = name
        self.threshold = threshold
        self.memberCount = memberCount
        self.vaultCount = vaultCount
    }
}

/// Reads and verifies a multisig account from two independent RPC endpoints before S03 allows adding it.
public protocol SquadronPreviewVerifying: Sendable {
    func verify(multisig: String) async throws -> SquadronPreview
}

/// Production verifier using `ChainCore.SolanaRpcClient.readVerified` and `SquadsAccounts.decodeMultisig`.
public struct VerifiedRpcSquadronVerifier: SquadronPreviewVerifying {
    private let endpointsProvider: @Sendable () async -> (String, String?)

    public init(endpointsProvider: @escaping @Sendable () async -> (String, String?)) {
        self.endpointsProvider = endpointsProvider
    }

    public func verify(multisig: String) async throws -> SquadronPreview {
        let (primary, secondary) = await endpointsProvider()
        guard let secondary else {
            throw RpcError.missingVerificationEndpoint
        }
        let client = try SolanaRpcClient(endpoint: primary, verificationEndpoint: secondary)
        let verified = try await client.readVerified([multisig])
        guard let account = verified.accounts.first ?? nil else {
            throw AccountDecodeError.malformedData("Account not found")
        }
        let decoded = try SquadsAccounts.decodeMultisig(account)
        return SquadronPreview(
            multisig: multisig,
            name: nil,
            threshold: Int(decoded.threshold),
            memberCount: decoded.members.count,
            vaultCount: 1
        )
    }
}

/// Loading state for the squadron roster.
public enum RosterLoadState: Equatable, Sendable {
    case idle
    case loading
    case loaded
    case stale
    case failed
}

/// Observable store for S03 Squadrons and the active squadron header across the shell.
@MainActor
public final class SquadronsStore: ObservableObject {
    public static let shared = SquadronsStore()

    @Published public private(set) var book: SquadronBook
    @Published public private(set) var listedItems: [SquadronListItem]
    @Published public private(set) var loadState: RosterLoadState

    public let verifier: any SquadronPreviewVerifying
    public let webHost: String

    private let defaults: UserDefaults
    private let storageKey = "opensquadron.squadrons.v1"

    public init(
        defaults: UserDefaults = .standard,
        webHost: String = "app.opensquadron.com",
        verifier: (any SquadronPreviewVerifying)? = nil,
        initialBook: SquadronBook? = nil,
        initialItems: [SquadronListItem]? = nil,
        initialLoadState: RosterLoadState? = nil
    ) {
        self.defaults = defaults
        self.webHost = webHost
        if let verifier {
            self.verifier = verifier
        } else {
            self.verifier = VerifiedRpcSquadronVerifier {
                await MainActor.run {
                    let s = SettingsStore.shared.settings
                    return (s.primaryEndpoint, s.secondaryEndpoint)
                }
            }
        }

        let loadedBook: SquadronBook
        if let initialBook {
            loadedBook = initialBook
        } else if let data = defaults.data(forKey: storageKey),
                  let decoded = try? JSONDecoder().decode(SquadronBook.self, from: data) {
            loadedBook = decoded
        } else {
            loadedBook = .empty
        }

        let seededItems: [SquadronListItem]
        if let initialItems {
            seededItems = initialItems
        } else {
            seededItems = Self.loadDebugSeedItems()
        }

        let resolvedBook: SquadronBook
        if initialBook == nil && !seededItems.isEmpty {
            let seeded = loadedBook.seeding(with: seededItems.map(\.multisig.value))
            resolvedBook = seeded.current == nil ? seeded.opening(seededItems[0].multisig.value) : seeded
        } else {
            resolvedBook = loadedBook
        }
        self.listedItems = seededItems
        self.book = resolvedBook
        self.loadState = initialLoadState ?? (seededItems.isEmpty && resolvedBook.added.isEmpty ? .idle : .loaded)
    }

    public var activeRows: [SquadronRowModel] {
        let keys = book.roster(listed: listedItems.map(\.multisig.value)).active
        return keys.map(rowModel(for:))
    }

    public var archivedRows: [SquadronRowModel] {
        let keys = book.roster(listed: listedItems.map(\.multisig.value)).archived
        return keys.map(rowModel(for:))
    }

    public var allListedKeys: [String] {
        let r = book.roster(listed: listedItems.map(\.multisig.value))
        return r.active + r.archived
    }

    public var currentMultisig: String? {
        if let current = book.current, activeRows.contains(where: { $0.multisig == current }) {
            return current
        }
        return activeRows.first?.multisig ?? listedItems.first?.multisig.value
    }

    public var currentRow: SquadronRowModel? {
        guard let multisig = currentMultisig else { return nil }
        return rowModel(for: multisig)
    }

    public func name(for multisig: String) -> String? {
        book.names[multisig] ?? listedItems.first(where: { $0.multisig.value == multisig })?.name
    }

    public func rowModel(for multisig: String) -> SquadronRowModel {
        if let item = listedItems.first(where: { $0.multisig.value == multisig }) {
            return SquadronRowModel(item: item, localName: book.names[multisig])
        }
        return SquadronRowModel(
            multisig: multisig,
            name: book.names[multisig],
            threshold: 0,
            memberCount: 0,
            navUsd: nil,
            pendingCount: 0,
            health: .ok
        )
    }

    public func openSquadron(_ multisig: String) {
        book = book.opening(multisig)
        persist()
    }

    public func addSquadron(_ multisig: String, preview: SquadronPreview? = nil) {
        book = book.adding(multisig)
        if book.current == nil {
            book = book.opening(multisig)
        }
        if let preview, !listedItems.contains(where: { $0.multisig.value == multisig }),
           let address = Address(rawValue: multisig),
           let health = SquadronListItemHealth(rawValue: "ok") {
            let item = SquadronListItem(
                multisig: address,
                name: preview.name,
                threshold: Int64(preview.threshold),
                memberCount: Int64(preview.memberCount),
                navUsd: nil,
                pendingCount: 0,
                health: health
            )
            listedItems.append(item)
        }
        loadState = .loaded
        persist()
    }

    public func archiveSquadron(_ multisig: String) {
        book = book.archiving(multisig)
        persist()
    }

    public func restoreSquadron(_ multisig: String) {
        book = book.restoring(multisig)
        persist()
    }

    public func renameSquadron(_ multisig: String, to name: String) {
        book = book.renaming(multisig, to: name)
        persist()
    }

    public func verifyPreview(multisig: String) async throws -> SquadronPreview {
        #if DEBUG
        if let local = listedItems.first(where: { $0.multisig.value == multisig }) {
            return SquadronPreview(
                multisig: multisig,
                name: name(for: multisig) ?? local.name,
                threshold: Int(local.threshold),
                memberCount: Int(local.memberCount),
                vaultCount: Self.debugVaultCount(for: multisig)
            )
        }
        #endif
        return try await verifier.verify(multisig: multisig)
    }

    public func refresh() async {
        loadState = activeRows.isEmpty && archivedRows.isEmpty ? .loading : loadState
        let seeded = Self.loadDebugSeedItems()
        if !seeded.isEmpty {
            listedItems = seeded
            book = book.seeding(with: seeded.map(\.multisig.value))
            loadState = .loaded
            persist()
        } else if !activeRows.isEmpty || !archivedRows.isEmpty {
            loadState = .loaded
        } else {
            loadState = .idle
        }
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(book) {
            defaults.set(data, forKey: storageKey)
        }
    }

    private static func loadDebugSeedItems() -> [SquadronListItem] {
        #if DEBUG
        guard let loader = try? CoreFixtureLoader(readData: { file in
            guard let data = ShellFixtures.data("core", file) else {
                throw ContractModelError.invalidPath(file)
            }
            return data
        }),
              let set = try? loader.loadAll()
        else {
            return []
        }
        let pending = Int64(set.proposals.filter { $0.status == .active || $0.status == .approved }.count)
        let healthFindings = set.findings.filter { $0.code == .HEALTH }
        let health = SquadronHealth(findings: healthFindings)
        let nav = Exact(rawValue: "16587.429")
        let title = set.snapshot.vaults.first?.name ?? "Treasury"
        guard let healthValue = SquadronListItemHealth(rawValue: health.rawValue) else { return [] }
        return [
            SquadronListItem(
                multisig: set.snapshot.multisig,
                name: title,
                threshold: set.snapshot.threshold,
                memberCount: Int64(set.snapshot.members.filter(\.vote).count),
                navUsd: nav,
                pendingCount: pending,
                health: healthValue
            )
        ]
        #else
        return []
        #endif
    }

    #if DEBUG
    private static func debugVaultCount(for multisig: String) -> Int {
        guard let data = ShellFixtures.data("core", "snapshot.json"),
              let snapshot = try? ContractJson.decode(SquadronSnapshot.self, shape: "SquadronSnapshot", from: data),
              snapshot.multisig.value == multisig
        else {
            return 1
        }
        return max(1, snapshot.vaults.count)
    }
    #endif
}
