import ChainCore
import Foundation

/// The complete set of public proposal link data. A URL never supplies
/// signing instructions, a wallet identity, endpoint settings or a network.
struct PublicProposalLink: Hashable, Sendable {
    let multisig: String
    let index: String

    init?(multisig: String, index: String) {
        guard multisig.utf8.count <= 44, (try? Base58.decodePublicKey(multisig)) != nil,
              index.utf8.count <= 20, let number = UInt64(index), number > 0,
              String(number) == index else { return nil }
        self.multisig = multisig
        self.index = index
    }

    /// Check the original spelling. URL.path can discard empty segments
    /// and decode escaped separators, which are never valid in this route.
    init?(_ raw: String) {
        guard raw.utf8.count <= 180, raw.utf8.allSatisfy({ (33...126).contains($0) }) else { return nil }
        let web = "https://\(ShellRegistry.webHost)/s/"
        let app = "\(ShellRoutes.appScheme)://s/"
        let prefix: String
        if raw.hasPrefix(web) { prefix = web }
        else if raw.hasPrefix(app) { prefix = app }
        else { return nil }
        let parts = raw.dropFirst(prefix.count).split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[1] == "proposals" || parts[1] == "p" else { return nil }
        self.init(multisig: String(parts[0]), index: String(parts[2]))
    }

    var url: URL {
        URL(string: "https://\(ShellRegistry.webHost)/s/\(multisig)/proposals/\(index)")!
    }
}
