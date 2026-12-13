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
    case address, vault, session, member, malformed, unsupported, signed, network, busy, denied, review, duplicate, timeout

    var errorDescription: String? {
        switch self {
        case .address: return "Enter the HTTPS address of a public website."
        case .vault: return "The transaction must use this vault as its only signer and fee payer."
        case .session: return "The page or account changed. Connect again before continuing."
        case .member: return "Connect a member wallet with permission to create proposals."
        case .malformed: return "The app sent an invalid transaction. Nothing was signed."
        case .unsupported: return WebsiteRequestError.unsupported.localizedDescription
        case .signed: return "Only unsigned transactions can become a vault proposal."
        case .network: return "This vault uses Solana Mainnet."
        case .busy: return "Finish the current request before starting another."
        case .duplicate: return "This proposal has already been submitted. Check its status before trying again."
        case .timeout: return "The request timed out. Ask the site for a new one."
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

struct BrowserRequest: Equatable {
    enum Action: String { case connect, disconnect, propose }
    let action: Action
    let session: String?
    let chain: String?
    let account: String?
    let transaction: String?

    static func read(_ body: Any) throws -> BrowserRequest {
        guard let text = body as? String, text.utf8.count <= 2304,
              let object = try? StrictJSON.parse(text).objectValue,
              let verb = object["action"]?.stringValue, let action = Action(rawValue: verb),
              object.values.allSatisfy({ $0.stringValue != nil }) else {
            throw BrowserIssue.malformed
        }
        let keys = Set(object.keys)
        let token = object["session"]?.stringValue
        if action != .connect {
            guard let token, UUID(uuidString: token)?.uuidString == token else { throw BrowserIssue.session }
        }
        switch action {
        case .connect:
            guard keys == ["action"] else { throw BrowserIssue.malformed }
        case .disconnect:
            guard keys == ["action", "session"] else { throw BrowserIssue.malformed }
        case .propose:
            guard object["chain"]?.stringValue == "solana:mainnet" else { throw BrowserIssue.network }
            guard keys == ["action", "session", "chain", "account", "transaction"] else { throw BrowserIssue.malformed }
        }
        return BrowserRequest(action: action, session: token, chain: object["chain"]?.stringValue,
                              account: object["account"]?.stringValue, transaction: object["transaction"]?.stringValue)
    }
}

/// A site can supply transaction bytes. Its descriptions and claimed outcomes are never trusted.
enum BrowserTransaction {
    static func packet(_ text: String, vault: String) throws -> WebsiteTransaction {
        guard text.utf8.count <= 1644, let bytes = Data(base64Encoded: text),
              bytes.base64EncodedString() == text else { throw BrowserIssue.malformed }
        do {
            return try WebsiteTransaction(wire: bytes, vault: vault)
        } catch WebsiteRequestError.signer { throw BrowserIssue.vault }
        catch WebsiteRequestError.signed { throw BrowserIssue.signed }
        catch WebsiteRequestError.unsupported { throw BrowserIssue.unsupported }
        catch { throw BrowserIssue.malformed }
    }

    static func instructions(_ text: String, vault: String) throws -> [ResolvedInstruction] {
        try packet(text, vault: vault).staticInstructions()
    }
}
