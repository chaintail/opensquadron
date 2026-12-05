import ChainCore
import Foundation

/// Product wording for S09 Proposals and S10 Proposal Detail, aligned with the screen specs.
/// Action titles and lines come solely from ChainCore's shared `WordingRenderer`.
public enum ProposalWords {
    public static let proposals = "Proposals"
    public static let needs = "Needs you"
    public static let active = "Active"
    public static let history = "History"
    public static let allVaults = "All vaults"
    public static let allKinds = "All kinds"
    public static let today = "Today"
    public static let now = "now"

    public static func vault(_ index: Int) -> String { "Vault \(index)" }
    public static func threshold(_ threshold: Int, of voters: Int) -> String {
        "\(threshold) of \(voters) signers approve before anything moves."
    }

    public static let emptyNeedsTitle = "Nothing needs you"
    public static let emptyNeedsLine = "Proposals that need your vote show here."
    public static let emptyNeedsAction = "Active proposals"
    public static let emptyActiveTitle = "No open proposals"
    public static let emptyActiveLine = "Create one from Send or the hedge planner."
    public static let emptyHistoryTitle = "No finished proposals yet"
    public static let readError = "Could not read proposals from either endpoint."
    public static let tryAgain = "Try again"

    public static let executed = "Executed"
    public static let rejected = "Rejected"
    public static let cancelled = "Cancelled"
    public static let voting = "Voting"
    public static let approved = "Approved"
    public static let stale = "Stale"
    public static let draft = "Draft"

    public static let proposedBy = "Proposed by"
    public static let you = "you"
    public static let permPropose = "Propose"
    public static let permVote = "Vote"
    public static let permExecute = "Execute"

    public static let verdictVaultLine = "The request was simulated as the vault."
    public static let verdictKeeperFill = "A Jupiter keeper fills it after execute."
    public static let verdictNone = "No simulation result for this proposal."
    public static let verdictContradicted = "The simulation does not match what this proposal says it does."
    public static let simulatedAsVault = "Simulated as vault"
    public static let requestSimulated = "Request simulated"
    public static let notSimulated = "Not simulated"
    public static let contradicted = "Contradicted"
    public static let fillByKeeper = "Fill by keeper"
    public static let agent = "Agent"

    public static let secChanges = "What changes"
    public static let secVenue = "Venue"
    public static let secInstructions = "Instructions"
    public static let secApprovals = "Approvals"
    public static let secReadFrom = "Read from"
    public static let decoded = "Decoded"
    public static let raw = "Raw"
    public static let heldUntilFill = "held until the fill"
    public static func position(_ venue: String) -> String { "\(venue) position" }

    public static let market = "Market"
    public static let side = "Side"
    public static let short = "Short"
    public static let long = "Long"
    public static let size = "Size"
    public static let collateral = "Collateral"
    public static let limitPrice = "Limit price"
    public static let expectedFill = "Expected fill"
    public static let liquidationPrice = "Liquidation price"
    public static func netExposure(_ asset: String) -> String { "Net \(asset) exposure" }
    public static let nowLabel = "Now"
    public static let afterLabel = "After"

    public static let program = "Program"
    public static let accounts = "Accounts"
    public static let data = "Data"
    public static let signer = "signer"
    public static let writable = "writable"
    public static let checkingExecute = "Checking the execute on both endpoints"
    public static func tableEntry(_ table: String, entry: Int) -> String {
        "Lookup table \(table), entry \(entry)"
    }

    public static let waitingOnYou = "Waiting on you"
    public static let notYet = "Not yet"
    public static func timeLock(wait: String, ordinal: String) -> String {
        "\(wait) wait after the \(ordinal) approval"
    }

    public static let accountsMatch = "Accounts match"
    public static let accountsDiffer = "Accounts differ"
    public static let mismatchTitle = "Endpoints disagree. Nothing to sign."
    public static let mismatchLine = "The two RPC endpoints returned different bytes for this proposal."
    public static func slot(_ formatted: String) -> String { "slot \(formatted)" }
    public static let proposalOnExplorer = "Proposal on explorer"
    public static let transactionOnExplorer = "Transaction on explorer"
    public static let copyLink = "Copy link"
    public static let linkCopied = "Link copied"

    public static let approve = "Approve"
    public static let reject = "Reject"
    public static let approveAnyway = "Approve anyway"
    public static let ack = "I read the warning above"
    public static let unknownBlockedLine = "This proposal contains an instruction the app cannot decode. You can reject or cancel it, not approve or execute it."
    public static let execute = "Execute"
    public static let cancel = "Cancel"
    public static let approveAndExecute = "Approve and execute"
    public static let proposeAgain = "Propose again"
    public static func youApproved(more: Int) -> String { "You approved. Waiting on \(more) more." }
    public static let rejectedNothingMoved = "Rejected. Nothing moved."
    public static let connectToVote = "Connect a wallet to vote"
    public static let connect = "Connect"
    public static func signsWith(wallet: String, key: String) -> String { "Signs with \(wallet), key \(key)" }

    public static let ordinals = [
        "first", "second", "third", "fourth", "fifth",
        "sixth", "seventh", "eighth", "ninth", "tenth",
    ]

    public static func venueName(_ venue: VenueId) -> String {
        switch venue {
        case .jupiter: return "Jupiter Perps"
        case .percolator: return "Percolator"
        case .phoenix: return "Phoenix"
        }
    }

    public static func kitSource(for venue: VenueId) -> KitSource {
        switch venue {
        case .jupiter: return .jupiter
        case .percolator: return .percolator
        case .phoenix: return .phoenix
        }
    }
}
