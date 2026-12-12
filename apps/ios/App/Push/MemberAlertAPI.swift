import ChainCore
import Foundation

struct MemberAlertSession: Sendable {
    let context: AlertContext
    let purpose: MemberAlertSignIn.Purpose
    let token: String
    let expiresAt: Int64
    private let issuedAt: Int64
    private let deadline: ContinuousClock.Instant

    init(_ response: SessionResponse, context: AlertContext, proof: MemberAlertSignIn, now: Int64) throws {
        guard context.trusted, context.scope.member == response.address.value, proof.address == response.address.value,
              context.scope.multisig == proof.multisig, response.expiresAt > now, response.expiresAt <= proof.expiresAt,
              proof.canSign(now: now), response.token.utf8.count == 43,
              response.token.utf8.allSatisfy({ byte in
                  (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) || byte == 45 || byte == 95
              })
        else { throw MemberAlertError.invalid }
        self.context = context
        purpose = proof.purpose
        token = response.token
        expiresAt = response.expiresAt
        issuedAt = now
        deadline = ContinuousClock.now.advanced(by: .milliseconds(response.expiresAt - now))
    }

    func matches(_ current: AlertContext, now: Int64, purpose: MemberAlertSignIn.Purpose = .alerts) -> Bool {
        current == context && current.trusted && self.purpose == purpose &&
            issuedAt <= now && now < expiresAt && ContinuousClock.now < deadline
    }
}

private final class AlertRedirectPolicy: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct MemberAlertAPI: Sendable {
    typealias Transport = @Sendable (URLRequest) async throws -> (Int, Data)
    let transport: Transport

    init(transport: @escaping Transport = { try await MemberAlertAPI.send($0) }) {
        self.transport = transport
    }

    /// Shared by member-only features. Reject redirects, credential and cookie
    /// reuse, cached responses and bodies beyond each endpoint's limit.
    static func send(_ request: URLRequest, maxBytes: Int = 8_192) async throws -> (Int, Data) {
        guard (1...1_048_576).contains(maxBytes),
              request.url?.absoluteString.hasPrefix(MemberAlertSignIn.apiOrigin + "/v1/") == true,
              !request.httpShouldHandleCookies else { throw MemberAlertError.invalid }
        try Task.checkCancellation()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 20
        let client = URLSession(configuration: configuration)
        defer { client.invalidateAndCancel() }
        let (bytes, reply) = try await client.bytes(for: request, delegate: AlertRedirectPolicy())
        guard let http = reply as? HTTPURLResponse, http.url == request.url,
              http.statusCode == 204 || http.mimeType?.lowercased() == "application/json"
        else { throw MemberAlertError.server }
        var data = Data()
        for try await byte in bytes {
            guard data.count < maxBytes else { throw MemberAlertError.invalid }
            data.append(byte)
        }
        return (http.statusCode, data)
    }

    private func request(
        _ path: String, body: Data? = nil, token: String? = nil, expecting: Int
    ) async throws -> Data {
        guard let url = URL(string: MemberAlertSignIn.apiOrigin + "/v1/" + path) else { throw MemberAlertError.invalid }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = body == nil ? "DELETE" : "POST"
        request.httpBody = body
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let result: (Int, Data)
        do { result = try await transport(request) }
        catch let error as MemberAlertError { throw error }
        catch { throw MemberAlertError.offline }
        let (status, data) = result
        guard status == expecting else {
            let failure = try? JSONDecoder().decode(ApiError.self, from: data)
            switch (status, failure?.error.code) {
            case (401, _): throw MemberAlertError.expired
            case (403, _): throw MemberAlertError.notMember
            case (_, "TARGET_OWNED"): throw MemberAlertError.owned
            case (400, "CHANNEL_UNAVAILABLE"), (404, _): throw MemberAlertError.server
            case (429, _), (500..., _): throw MemberAlertError.offline
            default: throw MemberAlertError.rejected
            }
        }
        guard (expecting == 204 ? data.isEmpty : (try? StrictJSON.parse(data).objectValue) != nil)
        else { throw MemberAlertError.invalid }
        return data
    }

    func signIn(_ proof: MemberAlertSignIn, signature: String, context: AlertContext, now: Int64) async throws -> MemberAlertSession {
        guard context.trusted, context.scope.member == proof.address, context.scope.multisig == proof.multisig,
              proof.canSign(now: now), proof.verify(signature: signature)
        else { throw MemberAlertError.changed }
        let body = try SessionRequest(address: Address(proof.address), message: proof.message, signature: Sig(signature))
        let data = try await request("session", body: JSONEncoder().encode(body), expecting: 200)
        let response = try JSONDecoder().decode(SessionResponse.self, from: data)
        return try MemberAlertSession(response, context: context, proof: proof, now: now)
    }

    func register(
        _ token: AppleAlertToken, events: Set<PushType>, context: AlertContext, session: MemberAlertSession, now: Int64
    ) async throws -> UUID {
        guard session.matches(context, now: now) else { throw MemberAlertError.expired }
        guard !events.isEmpty else { throw MemberAlertError.invalid }
        let registration = try DeviceRegistration(
            multisig: Address(context.scope.multisig), channel: .apns, target: token.target,
            events: PushType.allCases.filter(events.contains)
        )
        let data = try await request("devices", body: JSONEncoder().encode(registration), token: session.token, expecting: 201)
        let value = try JSONDecoder().decode(DeviceRegistered.self, from: data)
        guard let id = UUID(uuidString: value.id) else { throw MemberAlertError.invalid }
        return id
    }

    func revoke(_ digest: String, id: UUID?, context: AlertContext, session: MemberAlertSession, now: Int64) async throws {
        guard session.matches(context, now: now) else { throw MemberAlertError.expired }
        guard AlertJournal.validDigest(digest) else { throw MemberAlertError.invalid }
        if let id {
            do {
                _ = try await request("devices/" + id.uuidString.lowercased(), token: session.token, expecting: 204)
                return
            } catch MemberAlertError.server {
                // An id can already have retired. Only a confirmed revocation clears the journal.
            }
        }
        let body = ["multisig": context.scope.multisig, "channel": "apns", "targetSha256": digest]
        _ = try await request("devices/revoke", body: JSONEncoder().encode(body), token: session.token, expecting: 204)
    }
}
