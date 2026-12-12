import ChainCore
import Foundation

/// One device selection. Key the displayed data and in-flight requests by the same inputs.
struct TreasuryTarget: Equatable {
    let multisig: String
    let primary: String
    let secondary: String?
    let server: String

    init(_ multisig: String, settings: AppSettings) {
        self.multisig = multisig
        primary = settings.primaryEndpoint
        secondary = settings.secondaryEndpoint
        server = settings.serverUrl
    }
}

enum TreasuryCoverage: Equatable, Sendable {
    case valued
    case nativeOnly
    case serverUnavailable

    var description: String? {
        switch self {
        case .valued: return nil
        case .nativeOnly: return "Only SOL in Vault 0 is shown. Add a valuation server in Settings to see other assets and prices."
        case .serverUnavailable: return "Valuations unavailable. Only SOL in Vault 0 is shown."
        }
    }
}

struct TreasuryRead: Sendable {
    let overview: SquadronOverview
    let proposals: [ProposalView]
    let coverage: TreasuryCoverage
    /// nil means the optional venue read failed. An empty successful read is distinct.
    var positions: [PerpPosition]? = []

    /// Always read governance, proposals and the primary vault locally. A server outage must
    /// neither suppress those results nor turn a failed verification into a successful read.
    static func load(
        multisig: String, settings: AppSettings, transport: (any RpcTransport)?
    ) async throws -> TreasuryRead {
        guard (try? Base58.decodePublicKey(multisig)) != nil else {
            throw AccountDecodeError.malformedData("Invalid multisig address")
        }
        let reader = try LiveChainComposition.makeReader(settings: settings, transport: transport)
        async let remote = projection(SquadronOverview.self, shape: "SquadronOverview", server: settings.serverUrl,
                                      multisig: multisig, resource: "overview")
        async let venues = projection([PerpPosition].self, shape: "PerpPosition[]", server: settings.serverUrl,
                                      multisig: multisig, resource: "positions")
        let verified = try await reader.loadSquadronHomeAndProposals(multisig: multisig)
        try Task.checkCancellation()
        if let projected = await remote,
           let valued = merging(projected, with: verified.overview) {
            let positions = await venues
            let owners = Set(valued.snapshot.vaults.map(\.address))
            let checked = positions.flatMap { rows -> [PerpPosition]? in
                guard rows.allSatisfy({ owners.contains($0.owner) }),
                      Set(rows.map(\.account)).count == rows.count else { return nil }
                return rows
            }
            return TreasuryRead(overview: valued, proposals: verified.proposals, coverage: .valued, positions: checked)
        }
        return TreasuryRead(
            overview: verified.overview,
            proposals: verified.proposals,
            coverage: settings.serverUrl.isEmpty ? .nativeOnly : .serverUnavailable
        )
    }

    private static func projection<T: Decodable & Sendable>(
        _ type: T.Type, shape: String, server: String, multisig: String, resource: String
    ) async -> T? {
        guard let origin = SettingsProbe.normalizeOrigin(server),
              let url = URL(string: "\(origin)/v1/squadrons/\(multisig)/\(resource)") else { return nil }
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.url == url, !Task.isCancelled else { return nil }
        return try? ContractJson.decode(type, shape: shape, from: data)
    }

    /// Never use remote governance, proposal counts or unverified Receive destinations.
    /// Verify the PDA of each extra vault and reject ambiguous indices and mixed mint scales.
    static func merging(_ valued: SquadronOverview, with chain: SquadronOverview) -> SquadronOverview? {
        let local = chain.snapshot
        let remote = valued.snapshot
        guard remote.multisig == local.multisig,
              remote.createKey == local.createKey,
              remote.vaults.count <= 256,
              valued.observedAt >= 0 else { return nil }
        var addresses = [Int64: Address]()
        for vault in remote.vaults {
            guard let index = UInt8(exactly: vault.index),
                  addresses[vault.index] == nil,
                  let derived = try? SquadsPda.vault(multisig: local.multisig.value, index: index),
                  derived.address == vault.address.value else { return nil }
            addresses[vault.index] = vault.address
        }
        guard let first = local.vaults.first(where: { $0.index == 0 }),
              addresses[0] == first.address else { return nil }
        if let native = chain.balances.first(where: { $0.vaultIndex == 0 && $0.asset.mint.value == "SOL" }) {
            let remoteSOL = valued.balances.filter {
                $0.vaultIndex == 0 && $0.holder.value == "vault" && $0.asset.mint.value == "SOL"
            }
            guard remoteSOL.count <= 1, (remoteSOL.first?.amount.value ?? "0") == native.amount.value else {
                return nil
            }
        }
        var scales: [String: Int64] = ["SOL": 9]
        for balance in valued.balances {
            let mint = balance.asset.mint.value
            guard let vault = addresses[balance.vaultIndex],
                  balance.holder.value != "vault" || balance.owner == vault,
                  UInt8(exactly: balance.asset.decimals) != nil,
                  scales[mint] == nil || scales[mint] == balance.asset.decimals else { return nil }
            scales[mint] = balance.asset.decimals
        }
        let snapshot = SquadronSnapshot(
            multisig: local.multisig, createKey: local.createKey, configAuthority: local.configAuthority,
            threshold: local.threshold, timeLockSec: local.timeLockSec, transactionIndex: local.transactionIndex,
            staleTransactionIndex: local.staleTransactionIndex, rentCollector: local.rentCollector,
            members: local.members, vaults: remote.vaults, spendingLimits: local.spendingLimits, slot: local.slot
        )
        return SquadronOverview(
            snapshot: snapshot, balances: valued.balances, navUsd: valued.navUsd,
            dayChangeUsd: valued.dayChangeUsd, dayChangePct: valued.dayChangePct,
            liquidReservesUsd: valued.liquidReservesUsd, monthlySpendUsd: valued.monthlySpendUsd,
            runwayMonths: valued.runwayMonths, exposure: valued.exposure,
            pendingCount: chain.pendingCount, observedAt: valued.observedAt
        )
    }
}
