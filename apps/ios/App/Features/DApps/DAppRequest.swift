import ChainCore
import Foundation

/// Only the selected vault is exposed to sites. The signer and RPCs stay in native code.
struct BrowserVault: Equatable {
    let multisig: String
    let index: UInt8
    let address: String

    init(multisig: String, index: Int64, candidate: String) throws {
        guard let byte = UInt8(exactly: index),
              try SquadsPda.vault(multisig: multisig, index: byte).address == candidate else {
            throw BrowserIssue.vault
        }
        self.multisig = multisig
        self.index = byte
        self.address = candidate
    }
}

enum BrowserIssue: LocalizedError, Equatable {
    case address, vault, session, member, malformed, unsupported, signed, network, busy, denied, review

    var errorDescription: String? {
        switch self {
        case .address: return "Enter the HTTPS address of a public website."
        case .vault: return "The transaction must use this vault as its only signer and fee payer."
        case .session: return "The page or account changed. Connect again before continuing."
        case .member: return "Connect a member wallet with permission to create proposals."
        case .malformed: return "The app sent an invalid transaction. Nothing was signed."
        case .unsupported: return "This transaction needs additional signers, a lookup table or an unsupported message version."
        case .signed: return "Only unsigned transactions can become a vault proposal."
        case .network: return "This vault uses Solana Mainnet."
        case .busy: return "Finish the current request before starting another."
        case .denied: return "Request cancelled."
        case .review: return "The proposal could not be verified. No transaction was executed."
        }
    }
}

/// Return a canonical HTTPS origin. The displayed origin, the WebKit security origin and the
/// request's top-level document must agree. Never display credentials or a shortened host.
enum BrowserAddress {
    static func resolve(_ raw: String) throws -> URL {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.utf8.count <= 2048,
              !value.contains("\\"), !value.hasPrefix("/"),
              !value.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) || CharacterSet.whitespaces.contains($0) }) else {
            throw BrowserIssue.address
        }
        let text = value.contains("://") ? value : "https://" + value
        guard let url = URL(string: text), origin(url) != nil else { throw BrowserIssue.address }
        return url
    }

    static func origin(_ url: URL?) -> String? {
        guard let url, url.scheme?.lowercased() == "https",
              url.user == nil, url.password == nil, url.port == nil || url.port == 443,
              let host = url.host?.lowercased(), host.utf8.count <= 253 else { return nil }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2, let tld = labels.last, tld.count >= 2,
              !["local", "localhost", "lan", "internal", "home", "invalid", "localdomain", "onion"].contains(String(tld)),
              tld.utf8.allSatisfy({ (97...122).contains($0) }) else { return nil }
        for label in labels {
            guard (1...63).contains(label.utf8.count), label.first != "-", label.last != "-",
                  !label.hasPrefix("xn--"),
                  label.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }) else { return nil }
        }
        return "https://" + host
    }

    static func checkedOrigin(top: URL?, frame: URL?, scheme: String, host: String, port: Int, mainFrame: Bool) throws -> String {
        guard mainFrame, scheme == "https", port == 0 || port == 443, let origin = origin(top),
              origin == BrowserAddress.origin(frame), origin == "https://" + host.lowercased() else {
            throw BrowserIssue.session
        }
        return origin
    }
}

struct BrowserRequest: Decodable, Equatable {
    enum Action: String, Decodable { case connect, disconnect, propose }
    let action: Action
    let session: String?
    let chain: String?
    let account: String?
    let transaction: String?

    static func read(_ body: Any) throws -> BrowserRequest {
        guard let text = body as? String, text.utf8.count <= 2304,
              let request = try? JSONDecoder().decode(BrowserRequest.self, from: Data(text.utf8)) else {
            throw BrowserIssue.malformed
        }
        if request.action == .connect {
            guard request.session == nil else { throw BrowserIssue.malformed }
        } else {
            guard let session = request.session, UUID(uuidString: session) != nil else { throw BrowserIssue.session }
        }
        switch request.action {
        case .connect, .disconnect:
            guard request.transaction == nil, request.account == nil, request.chain == nil else { throw BrowserIssue.malformed }
        case .propose:
            guard request.chain == "solana:mainnet" else { throw BrowserIssue.network }
            guard request.account != nil, request.transaction != nil else { throw BrowserIssue.malformed }
        }
        return request
    }
}

/// Decode the outer Solana wire transaction locally. No signature, fee payer, blockhash or
/// descriptions supplied by the website are used to construct the signer's outer transaction.
struct BrowserTransaction {
    private var bytes: [UInt8]
    private var offset = 0

    static func instructions(_ text: String, vault: String) throws -> [ResolvedInstruction] {
        guard !text.isEmpty, text.utf8.count <= 1644, let data = try? ByteCodec.decodeCanonicalBase64(text),
              data.count <= 1232 else { throw BrowserIssue.malformed }
        var packet = BrowserTransaction(bytes: Array(data))
        return try packet.parse(vault)
    }

    private mutating func byte() throws -> UInt8 {
        guard offset < bytes.count else { throw BrowserIssue.malformed }
        defer { offset += 1 }
        return bytes[offset]
    }

    private mutating func take(_ count: Int) throws -> Data {
        guard count >= 0, count <= bytes.count - offset else { throw BrowserIssue.malformed }
        defer { offset += count }
        return Data(bytes[offset..<(offset + count)])
    }

    /// Canonical compact-u16. Alias encodings would make one request have multiple byte forms.
    private mutating func length() throws -> Int {
        var result = 0
        for i in 0..<3 {
            let b = Int(try byte())
            guard !(i > 0 && b == 0), !(i == 2 && b > 3) else { throw BrowserIssue.malformed }
            result |= (b & 0x7f) << (i * 7)
            if b < 128 { return result }
        }
        throw BrowserIssue.malformed
    }

    private mutating func parse(_ vault: String) throws -> [ResolvedInstruction] {
        guard try length() == 1 else { throw BrowserIssue.unsupported }
        guard try take(64).allSatisfy({ $0 == 0 }) else { throw BrowserIssue.signed }
        let first = try byte()
        let versioned = first & 0x80 != 0
        guard !versioned || first == 0x80 else { throw BrowserIssue.unsupported }
        let signatures = versioned ? try byte() : first
        guard signatures == 1, try byte() == 0 else { throw BrowserIssue.vault }
        let readonly = Int(try byte())
        let count = try length()
        guard count >= 2, count <= 64, readonly >= 1, readonly < count else { throw BrowserIssue.malformed }
        var accounts: [ResolvedAccountMeta] = []
        var keys = Set<String>()
        for i in 0..<count {
            let address = Base58.encode(try take(32))
            guard keys.insert(address).inserted else { throw BrowserIssue.malformed }
            accounts.append(ResolvedAccountMeta(pubkey: address, isSigner: i == 0, isWritable: i < count - readonly))
        }
        guard accounts[0].pubkey == vault else { throw BrowserIssue.vault }
        _ = try take(32)
        let number = try length()
        guard (1...64).contains(number) else { throw BrowserIssue.malformed }
        var result: [ResolvedInstruction] = []
        var touched = Set<Int>()
        for _ in 0..<number {
            let program = Int(try byte())
            guard program < count, !accounts[program].isSigner, !accounts[program].isWritable else { throw BrowserIssue.malformed }
            touched.insert(program)
            let n = try length()
            let indices = try take(n)
            let refs = try indices.map { b -> ResolvedAccountMeta in
                let index = Int(b)
                guard index < count else { throw BrowserIssue.unsupported }
                touched.insert(index)
                return accounts[index]
            }
            let size = try length()
            let data = try take(size)
            result.append(ResolvedInstruction(programId: accounts[program].pubkey, accounts: refs, dataHex: ByteCodec.hexEncode(data)))
        }
        if versioned, try length() != 0 { throw BrowserIssue.unsupported }
        guard offset == bytes.count, touched.contains(0), touched.count == count else { throw BrowserIssue.malformed }
        return result
    }
}
