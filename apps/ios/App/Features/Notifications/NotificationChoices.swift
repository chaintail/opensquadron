import ChainCore

/// UI order is independent of the order in which a Set happens to encode.
enum NotificationChoices {
    static let proposals: [PushType] = [.proposalNew, .proposalApproved, .proposalUnlocked, .proposalExecuted]
    static let monitoring: [PushType] = [.positionHealth, .agentProposal, .policyBreach, .auditVerdict]

    static func label(_ event: PushType) -> String {
        switch event {
        case .proposalNew: return "New proposals"
        case .proposalApproved: return "Approval threshold reached"
        case .proposalUnlocked: return "Ready to execute"
        case .proposalExecuted: return "Executed proposals"
        case .positionHealth: return "Position health"
        case .agentProposal: return "Agent proposals"
        case .policyBreach: return "Policy breaches"
        case .auditVerdict: return "Audit results"
        }
    }

    static func title(_ record: AlertRegistration, issue: MemberAlertError?) -> String {
        if issue == .storage { return "Can’t read alert settings" }
        if record.empty { return "Alerts are off" }
        if record.desired.isEmpty { return "Removal pending" }
        if issue == .permission { return "Alerts are muted" }
        if issue == .expired { return "Sign in to update alerts" }
        if record.confirmed && issue == nil { return "Alerts registered" }
        return "Check alert settings"
    }

    static func message(_ issue: MemberAlertError) -> String {
        switch issue {
        case .unavailable: return "Push notifications need a supported iPhone or iPad."
        case .permission: return "Allow notifications for OpenSquadron in iOS Settings, then try again."
        case .capability: return "This app build can’t register for Apple push notifications."
        case .invalid: return "The response couldn’t be verified. Review your settings and try again."
        case .changed: return "Your device, connection or wallet changed. Review the request again."
        case .notMember: return "This wallet is no longer a verified member. You can still remove its alerts."
        case .verification: return "Couldn’t verify this update with both Mainnet endpoints. Check your connection in Settings."
        case .server: return "The server isn’t accepting Apple notifications. Check back later."
        case .offline: return "The update couldn’t be confirmed. Check your connection and try again."
        case .expired: return "Confirm your identity in the wallet to continue."
        case .storage: return "Unlock this device and check its available storage, then reopen the app."
        case .owned: return "Another member already uses this device for this squadron. Remove their alerts first."
        case .rejected: return "The request wasn’t confirmed. Review it again when you’re ready."
        }
    }
}
