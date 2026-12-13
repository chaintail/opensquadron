import Foundation

/// The verb a hold confirms.
public enum HoldVerb: String, Sendable {
    case approve, reject, execute, cancel, propose, create
    case signIn = "sign in"
}

public struct HoldLabels: Equatable, Sendable {
    public let idle: String
    public let holding: String
    public let done: String
    /// The visible verb plus the object: "Hold to approve proposal 3".
    public let accessible: String
}

public enum HoldPhase: Sendable {
    case idle, holding, done
}

/// Pure rules behind the components, lifted from packages/ui-web `logic.ts`, tested without a view.
public enum KitLogic {
    /// Standard hold-to-confirm duration in milliseconds.
    public static let holdDurationMs = 1150
    /// Extended hold duration for reject and after an acknowledged warning.
    public static let holdLongDurationMs = 2300

    /// Labels for a hold button. `anyway` is the acknowledged form, "Hold to approve anyway".
    /// `done` names the hand-off: "Opening wallet", or the wallet's name on iOS ("Opening Phantom").
    public static func holdLabels(_ verb: HoldVerb, object: String, anyway: Bool = false, done: String = "Opening wallet") -> HoldLabels {
        let idle = "Hold to \(verb.rawValue)\(anyway ? " anyway" : "")"
        let accessible = "Hold to \(verb.rawValue) \(object)".trimmingCharacters(in: .whitespaces)
        return HoldLabels(idle: idle, holding: "Keep holding", done: done, accessible: accessible)
    }

    /// Fill fraction 0...1 after `elapsed` of a hold lasting `duration`. Linear.
    public static func holdProgress(elapsed: Double, duration: Double) -> Double {
        if duration <= 0 { return 1 }
        return min(1, max(0, elapsed / duration))
    }

    /// Hold length in ms: extended after an acknowledgement and always for reject.
    public static func holdMs(_ verb: HoldVerb, long: Bool?) -> Int {
        (long ?? (verb == .reject)) ? holdLongDurationMs : holdDurationMs
    }

    /// One dart per voter, left to right: approvals, your open slot, the rest, rejections last.
    public static func formation(_ input: FormationInput) -> FormationModel {
        let n = max(0, input.voters)
        let t = min(max(1, input.threshold), max(1, n))
        let ap = min(max(0, input.approved), n)
        let rj = min(max(0, input.rejected), n - ap)
        var darts: [DartState] = []
        for i in 0..<n {
            if i < ap {
                darts.append(.approved)
            } else if i >= n - rj {
                darts.append(.rejected)
            } else if input.yourTurn && i == ap {
                darts.append(.yours)
            } else {
                darts.append(.pending)
            }
        }
        let met = ap >= t
        if input.isRejected {
            return FormationModel(darts: darts, gateAfter: t, met: met, countStrong: "\(rj)", countRest: " rejected", accessible: "\(rj) rejected")
        }
        return FormationModel(darts: darts, gateAfter: t, met: met, countStrong: "\(ap)", countRest: " of \(t)", accessible: "\(ap) of \(t) approvals")
    }
}

public enum DartState: Sendable {
    case approved, pending, yours, rejected
}

public struct FormationInput: Equatable, Sendable {
    /// Members with the Vote permission.
    public var voters: Int
    public var threshold: Int
    public var approved: Int
    public var rejected: Int
    /// Your vote is still open on this proposal.
    public var yourTurn: Bool
    /// The proposal is rejected: the count reads "1 rejected".
    public var isRejected: Bool

    public init(voters: Int, threshold: Int, approved: Int, rejected: Int = 0, yourTurn: Bool = false, isRejected: Bool = false) {
        self.voters = voters
        self.threshold = threshold
        self.approved = approved
        self.rejected = rejected
        self.yourTurn = yourTurn
        self.isRejected = isRejected
    }
}

public struct FormationModel: Equatable, Sendable {
    public let darts: [DartState]
    /// The gate line sits after this many darts.
    public let gateAfter: Int
    public let met: Bool
    /// "1" of "1 of 2", set heavier.
    public let countStrong: String
    /// " of 2" or " rejected".
    public let countRest: String
    /// "1 of 2 approvals".
    public let accessible: String
}
