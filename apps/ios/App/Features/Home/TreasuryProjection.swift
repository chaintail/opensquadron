import ChainCore
import Foundation

/// A /positions response is independent of the spot price read. An older server
/// may supply neither timestamp. The device receipt can never stand in for an oracle.
struct VenueTimes: Equatable, Sendable {
    let receivedAt: Int64
    let readAt: Int64?
    let markAt: Int64?

    init(receivedAt: Int64, read: String?, mark: String?) throws {
        guard receivedAt > 0, receivedAt <= Int64.max - 10_000 else { throw URLError(.badServerResponse) }
        func timestamp(_ raw: String?) throws -> Int64? {
            guard let raw else { return nil }
            guard let value = Int64(raw), String(value) == raw,
                  value > 0, value <= receivedAt + 5_000 else { throw URLError(.badServerResponse) }
            return value
        }
        self.receivedAt = receivedAt
        readAt = try timestamp(read)
        markAt = try timestamp(mark)
        if let readAt, let markAt, markAt > readAt + 5_000 { throw URLError(.badServerResponse) }
    }
}

struct TreasuryProjection<Value: Sendable>: Sendable {
    let value: Value
    let times: VenueTimes
}

private final class ProjectionRedirectGuard: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSession, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) { completionHandler(nil) }
}

extension TreasuryRead {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config)
    }()

    static func projection<T: Decodable & Sendable>(
        _ type: T.Type, shape: String, server: String, multisig: String, resource: String
    ) async -> TreasuryProjection<T>? {
        guard let origin = SettingsProbe.normalizeOrigin(server),
              let url = URL(string: "\(origin)/v1/squadrons/\(multisig)/\(resource)") else { return nil }
        do {
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 10)
            request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
            let (bytes, response) = try await session.bytes(for: request, delegate: ProjectionRedirectGuard())
            let limit = 4 * 1_024 * 1_024
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  http.url == url, http.expectedContentLength <= limit else { return nil }
            var data = Data()
            for try await byte in bytes {
                guard data.count < limit else { return nil }
                data.append(byte)
            }
            try Task.checkCancellation()
            let times = try VenueTimes(
                receivedAt: KitTime.unixMs(Date()), read: http.value(forHTTPHeaderField: "X-OpenSquadron-Read-At"),
                mark: http.value(forHTTPHeaderField: "X-OpenSquadron-Mark-At")
            )
            return TreasuryProjection(value: try ContractJson.decode(type, shape: shape, from: data), times: times)
        } catch { return nil }
    }

    /// A failed /overview cannot turn a configured extra vault into a foreign owner.
    /// Find each vault by PDA. A partial or ambiguous response is unavailable as a whole.
    static func positionOwners(
        _ rows: [PerpPosition], snapshot: SquadronSnapshot, allowOtherVaults: Bool
    ) -> [String: UInt8]? {
        guard rows.count <= 2_304, Set(rows.map(\.account)).count == rows.count else { return nil }
        var owners = Set(rows.map(\.owner.value))
        guard owners.count <= 256 else { return nil }
        var result: [String: UInt8] = [:]
        for vault in snapshot.vaults where owners.contains(vault.address.value) {
            guard let index = UInt8(exactly: vault.index),
                  let expected = try? SquadsPda.vault(multisig: snapshot.multisig.value, index: index),
                  expected.address == vault.address.value else { return nil }
            owners.remove(expected.address)
            result[expected.address] = index
        }
        if !owners.isEmpty && allowOtherVaults {
            for index in UInt8.min...UInt8.max {
                guard !Task.isCancelled,
                      let expected = try? SquadsPda.vault(multisig: snapshot.multisig.value, index: index) else { return nil }
                if owners.remove(expected.address) != nil { result[expected.address] = index }
                if owners.isEmpty { break }
            }
        }
        return owners.isEmpty ? result : nil
    }
}
