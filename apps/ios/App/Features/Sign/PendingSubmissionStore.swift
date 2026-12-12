import ChainCore
import Foundation

/// Thrown when durable pending-submission storage cannot read or flush synchronously before opening
/// the wallet or broadcasting a signed transaction (AND-12).
public struct PendingSubmissionPersistenceError: Error, Equatable, LocalizedError, Sendable {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }

    public var errorDescription: String? { message }
}

/// Lifecycle stage of a durable pending submission record.
///
/// - `.awaitingWallet`: written synchronously before opening Phantom or Solflare.
/// - `.sending`: written synchronously after local Ed25519 verification and before calling
///   `sendTransaction`, carrying the verified signature and confirmed `lastValidBlockHeight`.
public enum PendingSubmissionStage: String, Codable, Equatable, Sendable {
    case awaitingWallet
    case sending
}

/// Durable record of an in-flight signing action scoped by `(multisig, index, action, signer)`
/// (AND-08, AND-12, AND-13). Holds public proposal identifiers and transaction signatures only,
/// never private keys or wallet session tokens.
public struct PendingSubmissionRecord: Equatable, Sendable {
    public let multisig: String
    public let index: String
    public let action: SignSheetAction
    public let signer: String
    public let stage: PendingSubmissionStage
    public let signature: String?
    public let lastValidBlockHeight: UInt64
    public let recordedAtMs: Int64

    public init(
        multisig: String,
        index: String,
        action: SignSheetAction,
        signer: String,
        stage: PendingSubmissionStage,
        signature: String?,
        lastValidBlockHeight: UInt64,
        recordedAtMs: Int64
    ) {
        self.multisig = multisig
        self.index = index
        self.action = action
        self.signer = signer
        self.stage = stage
        self.signature = signature
        self.lastValidBlockHeight = lastValidBlockHeight
        self.recordedAtMs = recordedAtMs
    }

    fileprivate var key: PendingSubmissionKey {
        PendingSubmissionKey(multisig: multisig, index: index, action: action, signer: signer)
    }
}

/// A stored pending record (or the entire persisted blob) that could not be decoded cleanly.
/// Never dropped silently: blocks starting a new wallet session until two-endpoint signature
/// status settles any recoverable signature (AND-12).
public struct UnreadablePendingConflict: Equatable, Sendable {
    public let reason: String
    public let signature: String?
    public let pendingSigner: String?
    public let pendingAction: SignSheetAction?
    /// Canonical JSON text of the single unreadable entry (nil when `wholeStoreCorrupt == true`).
    public let rawEntry: String?
    public let wholeStoreCorrupt: Bool

    public init(
        reason: String,
        signature: String? = nil,
        pendingSigner: String? = nil,
        pendingAction: SignSheetAction? = nil,
        rawEntry: String? = nil,
        wholeStoreCorrupt: Bool = false
    ) {
        self.reason = reason
        self.signature = signature
        self.pendingSigner = pendingSigner
        self.pendingAction = pendingAction
        self.rawEntry = rawEntry
        self.wholeStoreCorrupt = wholeStoreCorrupt
    }
}

/// Result of querying `PendingSubmissionStoring.findConflict` for `(multisig, index, action, signer)`.
public enum PendingConflict: Equatable, Sendable {
    case valid(PendingSubmissionRecord)
    case unreadable(UnreadablePendingConflict)
}

/// Durable storage contract for pending submissions across Back, timeouts, and process death.
public protocol PendingSubmissionStoring: Sendable {
    func load(multisig: String, index: String, action: SignSheetAction, signer: String) -> PendingSubmissionRecord?
    func loadPending(multisig: String, signer: String) -> [PendingSubmissionRecord]
    @discardableResult func clearIfMatching(_ record: PendingSubmissionRecord) -> Bool
    func loadForProposal(multisig: String, index: String, signer: String) -> [PendingSubmissionRecord]
    func loadPendingExecutions(multisig: String, index: String) -> [PendingSubmissionRecord]
    func findConflict(multisig: String, index: String, action: SignSheetAction, signer: String) -> PendingConflict?
    func verifyWritable() throws
    func save(_ record: PendingSubmissionRecord) throws
    func clear(multisig: String, index: String, action: SignSheetAction, signer: String)
    func clearUnreadableEntry(rawEntry: String)
    func retainInMemoryFallback(_ record: PendingSubmissionRecord)
}

// MARK: - Codec & Conflict Resolution (Fail Closed on Unreadable Records)

private struct PendingSubmissionKey: Hashable, Sendable {
    let multisig: String
    let index: String
    let action: SignSheetAction
    let signer: String
}

private struct UnreadablePendingEntry: Equatable, Sendable {
    let raw: JSONValue
    let rawCanonical: String
    let multisig: String?
    let index: String?
    let action: SignSheetAction?
    let signer: String?
    let signature: String?
    let reason: String

    func conflictsWithOwnOrUnknown(
        multisig queryMultisig: String,
        index queryIndex: String,
        action queryAction: SignSheetAction,
        signer querySigner: String
    ) -> Bool {
        guard let multisig, let index else {
            // Missing squadron/proposal scope: fail closed for every proposal.
            return true
        }
        guard multisig == queryMultisig && index == queryIndex else {
            return false
        }
        if let signer, signer != querySigner {
            return false
        }
        guard let action else {
            return true
        }
        return PendingSubmissionLogic.actionsConflictForSameSigner(existing: action, query: queryAction)
    }

    func conflictsWithCrossMemberExecution(multisig queryMultisig: String, index queryIndex: String) -> Bool {
        guard let multisig, let index else {
            return true
        }
        guard multisig == queryMultisig && index == queryIndex else {
            return false
        }
        guard let action else {
            return true
        }
        return action.executesProposal
    }

    func toConflict() -> UnreadablePendingConflict {
        UnreadablePendingConflict(
            reason: reason,
            signature: signature,
            pendingSigner: signer,
            pendingAction: action,
            rawEntry: rawCanonical,
            wholeStoreCorrupt: false
        )
    }
}

private enum DecodedPendingStore: Equatable, Sendable {
    case parsed(valid: [PendingSubmissionRecord], unreadable: [UnreadablePendingEntry])
    case wholeBlobCorrupt
}

private enum PendingSubmissionLogic {
    static func relatedOwnActions(_ action: SignSheetAction) -> [SignSheetAction] {
        switch action {
        case .approve: return [.approveAndExecute, .reject]
        case .reject: return [.approve, .approveAndExecute]
        case .execute: return [.approveAndExecute, .cancel]
        case .cancel: return [.execute, .approveAndExecute]
        case .approveAndExecute: return [.approve, .execute, .reject, .cancel]
        }
    }

    static func actionsConflictForSameSigner(existing: SignSheetAction, query: SignSheetAction) -> Bool {
        existing == query || relatedOwnActions(query).contains(existing)
    }

    static func mergeValidEntries(
        diskValid: [PendingSubmissionRecord],
        fallback: [PendingSubmissionKey: PendingSubmissionRecord]
    ) -> [PendingSubmissionRecord] {
        if fallback.isEmpty { return diskValid }
        var orderedKeys: [PendingSubmissionKey] = []
        var byKey: [PendingSubmissionKey: PendingSubmissionRecord] = [:]
        for (k, v) in fallback {
            if byKey[k] == nil { orderedKeys.append(k) }
            byKey[k] = v
        }
        for entry in diskValid {
            let k = entry.key
            if byKey[k] == nil { orderedKeys.append(k) }
            byKey[k] = entry
        }
        return orderedKeys.compactMap { byKey[$0] }
    }

    static func resolveConflict(
        decoded: DecodedPendingStore,
        fallback: [PendingSubmissionKey: PendingSubmissionRecord],
        multisig: String,
        index: String,
        action: SignSheetAction,
        signer: String
    ) -> PendingConflict? {
        guard case .parsed(let diskValid, let unreadable) = decoded else {
            return .unreadable(
                UnreadablePendingConflict(
                    reason: "Stored pending submission data on this device could not be read.",
                    wholeStoreCorrupt: true
                )
            )
        }
        let merged = mergeValidEntries(diskValid: diskValid, fallback: fallback)

        // 1. Exact or related own valid pending submission.
        if let exact = merged.first(where: {
            $0.multisig == multisig && $0.index == index && $0.action == action && $0.signer == signer
        }) {
            return .valid(exact)
        }
        for related in relatedOwnActions(action) {
            if let hit = merged.first(where: {
                $0.multisig == multisig && $0.index == index && $0.action == related && $0.signer == signer
            }) {
                return .valid(hit)
            }
        }

        // 2. Unreadable entry matching this signer's action (or lacking scope).
        if let bad = unreadable.first(where: {
            $0.conflictsWithOwnOrUnknown(multisig: multisig, index: index, action: action, signer: signer)
        }) {
            return .unreadable(bad.toConflict())
        }

        // 3. Cross-member valid or unreadable execution on the same proposal.
        if action.executesProposal {
            if let otherExec = merged.first(where: {
                $0.multisig == multisig && $0.index == index && $0.action.executesProposal
            }) {
                return .valid(otherExec)
            }
            if let badExec = unreadable.first(where: {
                $0.conflictsWithCrossMemberExecution(multisig: multisig, index: index)
            }) {
                return .unreadable(badExec.toConflict())
            }
        }
        return nil
    }
}

private enum PendingSubmissionCodec {
    static func encode(valid: [PendingSubmissionRecord], preservedRaw: [JSONValue]) -> Data {
        var elements: [JSONValue] = valid.map { entry in
            var obj: [String: JSONValue] = [
                "multisig": .string(entry.multisig),
                "index": .string(entry.index),
                "action": .string(entry.action.rawValue),
                "signer": .string(entry.signer),
                "stage": .string(entry.stage.rawValue),
                "lastValidBlockHeight": .uint64(entry.lastValidBlockHeight),
                "recordedAtMs": .number(String(entry.recordedAtMs)),
            ]
            if let sig = entry.signature {
                obj["signature"] = .string(sig)
            }
            return .object(obj)
        }
        elements.append(contentsOf: preservedRaw)
        return StrictJSON.encodeData(.array(elements), sortedKeys: true)
    }

    static func decodeAll(_ data: Data) -> DecodedPendingStore {
        let trimmed = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let trimmed else {
            return .wholeBlobCorrupt
        }
        if trimmed.isEmpty {
            return .parsed(valid: [], unreadable: [])
        }
        guard let root = try? StrictJSON.parse(data),
              let array = root.arrayValue
        else {
            return .wholeBlobCorrupt
        }

        var valid: [PendingSubmissionRecord] = []
        var unreadable: [UnreadablePendingEntry] = []
        for element in array {
            switch decodeOne(element) {
            case .success(let record):
                valid.append(record)
            case .failure(let bad):
                unreadable.append(bad)
            }
        }
        return .parsed(valid: valid, unreadable: unreadable)
    }

    private enum OneResult {
        case success(PendingSubmissionRecord)
        case failure(UnreadablePendingEntry)
    }

    private static func decodeOne(_ element: JSONValue) -> OneResult {
        let canonical = StrictJSON.stringify(element, sortedKeys: true)
        guard let obj = element.objectValue else {
            return .failure(
                UnreadablePendingEntry(
                    raw: element,
                    rawCanonical: canonical,
                    multisig: nil,
                    index: nil,
                    action: nil,
                    signer: nil,
                    signature: nil,
                    reason: "A stored pending submission entry is malformed."
                )
            )
        }

        let multisig = obj["multisig"]?.stringValue.flatMap { isValidPubkey($0) ? $0 : nil }
        let index = obj["index"]?.stringValue.flatMap { ByteCodec.isValidU64($0) ? $0 : nil }
        let action = obj["action"]?.stringValue.flatMap(SignSheetAction.init(rawValue:))
        let signer = obj["signer"]?.stringValue.flatMap { isValidPubkey($0) ? $0 : nil }
        let stage = obj["stage"]?.stringValue.flatMap(PendingSubmissionStage.init(rawValue:))
        let signature = obj["signature"]?.stringValue.flatMap { isValidSignature($0) ? $0 : nil }

        let lastValidHeight: UInt64? = obj["lastValidBlockHeight"]?.numberLexeme.flatMap { lexeme in
            guard ByteCodec.isValidU64(lexeme),
                  let v = UInt64(lexeme),
                  v <= BlockhashExpiry.maxSafeInteger
            else { return nil }
            return v
        }
        let recordedAtMs: Int64? = obj["recordedAtMs"]?.numberLexeme.flatMap { lexeme in
            guard let v = Int64(lexeme), v >= 0 else { return nil }
            return v
        }

        let stageValid: Bool
        if let stage {
            switch stage {
            case .awaitingWallet:
                stageValid = (obj["signature"] == nil || obj["signature"] == .null || signature != nil)
            case .sending:
                stageValid = (signature != nil)
            }
        } else {
            stageValid = false
        }

        guard let multisig,
              let index,
              let action,
              let signer,
              let stage,
              stageValid,
              let lastValidHeight,
              let recordedAtMs
        else {
            return .failure(
                UnreadablePendingEntry(
                    raw: element,
                    rawCanonical: canonical,
                    multisig: multisig,
                    index: index,
                    action: action,
                    signer: signer,
                    signature: signature,
                    reason: "A stored pending submission record is incomplete or unreadable."
                )
            )
        }

        return .success(
            PendingSubmissionRecord(
                multisig: multisig,
                index: index,
                action: action,
                signer: signer,
                stage: stage,
                signature: signature,
                lastValidBlockHeight: lastValidHeight,
                recordedAtMs: recordedAtMs
            )
        )
    }

    private static func isValidPubkey(_ value: String) -> Bool {
        (try? Base58.decodePublicKey(value)) != nil
    }

    private static func isValidSignature(_ value: String) -> Bool {
        (try? Base58.decodeSignature(value)) != nil
    }
}

// MARK: - Durable File Store (Atomic Synchronous Write)

/// Device-local file store writing pending submission records synchronously with atomic file
/// replacement (`Data.write(to:options:.atomic)`) so state survives abrupt termination before the
/// wallet opens and before `sendTransaction` runs. Never drops unreadable entries or corrupt blobs.
public final class FilePendingSubmissionStore: PendingSubmissionStoring, @unchecked Sendable {
    public static let shared = FilePendingSubmissionStore()

    private let lock = NSLock()
    private let fileURL: URL
    private let probeURL: URL
    private var inMemoryFallback: [PendingSubmissionKey: PendingSubmissionRecord] = [:]
    private var writeProbeSeq: UInt64 = 0

    public init(fileURL: URL? = nil) {
        if let fileURL {
            self.fileURL = fileURL
            self.probeURL = fileURL.deletingLastPathComponent().appendingPathComponent(".pending-write-probe")
        } else {
            let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            let dir = base.appendingPathComponent("OpenSquadron", isDirectory: true)
            self.fileURL = dir.appendingPathComponent("pending-submissions-v1.json")
            self.probeURL = dir.appendingPathComponent(".pending-write-probe")
        }
    }

    public func load(multisig: String, index: String, action: SignSheetAction, signer: String) -> PendingSubmissionRecord? {
        lock.withLock {
            validEntriesLocked().first {
                $0.multisig == multisig && $0.index == index && $0.action == action && $0.signer == signer
            }
        }
    }

    public func loadPending(multisig: String, signer: String) -> [PendingSubmissionRecord] {
        lock.withLock {
            validEntriesLocked().filter { $0.multisig == multisig && $0.signer == signer }
                .sorted { $0.recordedAtMs > $1.recordedAtMs }
        }
    }

    public func loadForProposal(multisig: String, index: String, signer: String) -> [PendingSubmissionRecord] {
        lock.withLock {
            validEntriesLocked().filter {
                $0.multisig == multisig && $0.index == index && $0.signer == signer
            }
        }
    }

    public func loadPendingExecutions(multisig: String, index: String) -> [PendingSubmissionRecord] {
        lock.withLock {
            validEntriesLocked().filter {
                $0.multisig == multisig && $0.index == index && $0.action.executesProposal
            }
        }
    }

    public func findConflict(multisig: String, index: String, action: SignSheetAction, signer: String) -> PendingConflict? {
        lock.withLock {
            PendingSubmissionLogic.resolveConflict(
                decoded: readRawStateLocked(),
                fallback: inMemoryFallback,
                multisig: multisig,
                index: index,
                action: action,
                signer: signer
            )
        }
    }

    public func verifyWritable() throws {
        try lock.withLock {
            if case .wholeBlobCorrupt = readRawStateLocked() {
                throw PendingSubmissionPersistenceError(
                    "Stored pending submission data on this device could not be read."
                )
            }
            writeProbeSeq &+= 1
            do {
                let dir = probeURL.deletingLastPathComponent()
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                try Data("\(writeProbeSeq)".utf8).write(to: probeURL, options: .atomic)
            } catch {
                throw PendingSubmissionPersistenceError(
                    "Could not write pending submission state before opening wallet."
                )
            }
        }
    }

    public func save(_ record: PendingSubmissionRecord) throws {
        try lock.withLock {
            guard case .parsed(let existingValid, let unreadable) = readRawStateLocked() else {
                throw PendingSubmissionPersistenceError(
                    "Stored pending submission data on this device could not be read."
                )
            }
            let updated = existingValid.filter { $0.key != record.key } + [record]
            try writeAllLocked(valid: updated, preservedRaw: unreadable.map(\.raw))
            inMemoryFallback.removeValue(forKey: record.key)
        }
    }

    public func clear(multisig: String, index: String, action: SignSheetAction, signer: String) {
        lock.withLock {
            let target = PendingSubmissionKey(multisig: multisig, index: index, action: action, signer: signer)
            switch readRawStateLocked() {
            case .wholeBlobCorrupt:
                // Never overwrite or erase a corrupt blob on disk.
                inMemoryFallback.removeValue(forKey: target)
            case .parsed(let existingValid, let unreadable):
                if existingValid.contains(where: { $0.key == target }) {
                    let remaining = existingValid.filter { $0.key != target }
                    try? writeAllLocked(valid: remaining, preservedRaw: unreadable.map(\.raw))
                }
                inMemoryFallback.removeValue(forKey: target)
            }
        }
    }

    /// A delayed status result must never erase a newer transaction for the same action.
    @discardableResult
    public func clearIfMatching(_ record: PendingSubmissionRecord) -> Bool {
        lock.withLock {
            guard case .parsed(let valid, let unreadable) = readRawStateLocked(),
                  PendingSubmissionLogic.mergeValidEntries(diskValid: valid, fallback: inMemoryFallback)
                    .first(where: { $0.key == record.key }) == record
            else { return false }
            let remaining = valid.filter { $0.key != record.key }
            do {
                try writeRemainingLocked(valid: remaining, unreadable: unreadable)
            } catch {
                return false
            }
            inMemoryFallback.removeValue(forKey: record.key)
            return true
        }
    }

    public func clearUnreadableEntry(rawEntry: String) {
        lock.withLock {
            guard case .parsed(let existingValid, let unreadable) = readRawStateLocked() else { return }
            guard let idx = unreadable.firstIndex(where: { $0.rawCanonical == rawEntry }) else { return }
            var remainingUnreadable = unreadable
            remainingUnreadable.remove(at: idx)
            try? writeAllLocked(valid: existingValid, preservedRaw: remainingUnreadable.map(\.raw))
        }
    }

    public func retainInMemoryFallback(_ record: PendingSubmissionRecord) {
        lock.withLock {
            inMemoryFallback[record.key] = record
        }
    }

    private func validEntriesLocked() -> [PendingSubmissionRecord] {
        let disk: [PendingSubmissionRecord]
        if case .parsed(let valid, _) = readRawStateLocked() {
            disk = valid
        } else {
            disk = []
        }
        return PendingSubmissionLogic.mergeValidEntries(diskValid: disk, fallback: inMemoryFallback)
    }

    private func readRawStateLocked() -> DecodedPendingStore {
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            return .parsed(valid: [], unreadable: [])
        }
        guard let data = try? Data(contentsOf: fileURL) else {
            return .wholeBlobCorrupt
        }
        return PendingSubmissionCodec.decodeAll(data)
    }

    private func writeRemainingLocked(valid: [PendingSubmissionRecord], unreadable: [UnreadablePendingEntry]) throws {
        try writeAllLocked(valid: valid, preservedRaw: unreadable.map(\.raw))
    }

    private func writeAllLocked(valid: [PendingSubmissionRecord], preservedRaw: [JSONValue]) throws {
        do {
            if valid.isEmpty && preservedRaw.isEmpty {
                if FileManager.default.fileExists(atPath: fileURL.path) {
                    try FileManager.default.removeItem(at: fileURL)
                }
            } else {
                let dir = fileURL.deletingLastPathComponent()
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let encoded = PendingSubmissionCodec.encode(valid: valid, preservedRaw: preservedRaw)
                try encoded.write(to: fileURL, options: .atomic)
            }
        } catch let err as PendingSubmissionPersistenceError {
            throw err
        } catch {
            throw PendingSubmissionPersistenceError("Could not persist pending submission state.")
        }
    }
}

// MARK: - In-Memory Store (Unit Tests & Previews)

/// Thread-safe in-memory `PendingSubmissionStoring` implementation using the exact same codec and
/// fail-closed conflict resolution as `FilePendingSubmissionStore`, plus test hooks for injecting
/// corrupt bytes or simulated write failures.
public final class InMemoryPendingSubmissionStore: PendingSubmissionStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var rawBytes: Data?
    private var inMemoryFallback: [PendingSubmissionKey: PendingSubmissionRecord] = [:]
    private var failWritesFlag = false
    private var failAfterWriteCount: Int?
    private var writeCount = 0
    private var savedHistory: [PendingSubmissionRecord] = []

    public init() {}

    public func setRawBytes(_ data: Data?) {
        lock.withLock { rawBytes = data }
    }

    public func currentRawBytes() -> Data? {
        lock.withLock { rawBytes }
    }

    public func setFailWrites(_ fail: Bool) {
        lock.withLock {
            failWritesFlag = fail
            failAfterWriteCount = nil
        }
    }

    public func setFailAfterWrites(_ count: Int?) {
        lock.withLock {
            failAfterWriteCount = count
            failWritesFlag = false
        }
    }

    private func writeRemainingLocked(valid: [PendingSubmissionRecord], unreadable: [UnreadablePendingEntry]) throws {
        if failWritesFlag {
            throw PendingSubmissionPersistenceError("Simulated pending submission write failure.")
        }
        rawBytes = valid.isEmpty && unreadable.isEmpty
            ? nil : PendingSubmissionCodec.encode(valid: valid, preservedRaw: unreadable.map(\.raw))
    }

    public func recordedSaves() -> [PendingSubmissionRecord] {
        lock.withLock { savedHistory }
    }

    public func load(multisig: String, index: String, action: SignSheetAction, signer: String) -> PendingSubmissionRecord? {
        lock.withLock {
            validEntriesLocked().first {
                $0.multisig == multisig && $0.index == index && $0.action == action && $0.signer == signer
            }
        }
    }

    public func loadPending(multisig: String, signer: String) -> [PendingSubmissionRecord] {
        lock.withLock {
            validEntriesLocked().filter { $0.multisig == multisig && $0.signer == signer }
                .sorted { $0.recordedAtMs > $1.recordedAtMs }
        }
    }

    public func loadForProposal(multisig: String, index: String, signer: String) -> [PendingSubmissionRecord] {
        lock.withLock {
            validEntriesLocked().filter {
                $0.multisig == multisig && $0.index == index && $0.signer == signer
            }
        }
    }

    public func loadPendingExecutions(multisig: String, index: String) -> [PendingSubmissionRecord] {
        lock.withLock {
            validEntriesLocked().filter {
                $0.multisig == multisig && $0.index == index && $0.action.executesProposal
            }
        }
    }

    public func findConflict(multisig: String, index: String, action: SignSheetAction, signer: String) -> PendingConflict? {
        lock.withLock {
            PendingSubmissionLogic.resolveConflict(
                decoded: readRawStateLocked(),
                fallback: inMemoryFallback,
                multisig: multisig,
                index: index,
                action: action,
                signer: signer
            )
        }
    }

    public func verifyWritable() throws {
        try lock.withLock {
            if case .wholeBlobCorrupt = readRawStateLocked() {
                throw PendingSubmissionPersistenceError(
                    "Stored pending submission data on this device could not be read."
                )
            }
            if failWritesFlag {
                throw PendingSubmissionPersistenceError("Could not write pending submission state before opening wallet.")
            }
        }
    }

    public func save(_ record: PendingSubmissionRecord) throws {
        try lock.withLock {
            guard case .parsed(let existingValid, let unreadable) = readRawStateLocked() else {
                throw PendingSubmissionPersistenceError(
                    "Stored pending submission data on this device could not be read."
                )
            }
            if failWritesFlag {
                throw PendingSubmissionPersistenceError("Simulated pending submission write failure.")
            }
            if let limit = failAfterWriteCount, writeCount >= limit {
                throw PendingSubmissionPersistenceError("Simulated pending submission write failure.")
            }
            writeCount += 1
            let updated = existingValid.filter { $0.key != record.key } + [record]
            rawBytes = PendingSubmissionCodec.encode(valid: updated, preservedRaw: unreadable.map(\.raw))
            savedHistory.append(record)
            inMemoryFallback.removeValue(forKey: record.key)
        }
    }

    public func clear(multisig: String, index: String, action: SignSheetAction, signer: String) {
        lock.withLock {
            let target = PendingSubmissionKey(multisig: multisig, index: index, action: action, signer: signer)
            switch readRawStateLocked() {
            case .wholeBlobCorrupt:
                inMemoryFallback.removeValue(forKey: target)
            case .parsed(let existingValid, let unreadable):
                if existingValid.contains(where: { $0.key == target }) {
                    let remaining = existingValid.filter { $0.key != target }
                    if remaining.isEmpty && unreadable.isEmpty {
                        rawBytes = nil
                    } else {
                        rawBytes = PendingSubmissionCodec.encode(valid: remaining, preservedRaw: unreadable.map(\.raw))
                    }
                }
                inMemoryFallback.removeValue(forKey: target)
            }
        }
    }

    /// A delayed status result must never erase a newer transaction for the same action.
    @discardableResult
    public func clearIfMatching(_ record: PendingSubmissionRecord) -> Bool {
        lock.withLock {
            guard case .parsed(let valid, let unreadable) = readRawStateLocked(),
                  PendingSubmissionLogic.mergeValidEntries(diskValid: valid, fallback: inMemoryFallback)
                    .first(where: { $0.key == record.key }) == record
            else { return false }
            let remaining = valid.filter { $0.key != record.key }
            do {
                try writeRemainingLocked(valid: remaining, unreadable: unreadable)
            } catch {
                return false
            }
            inMemoryFallback.removeValue(forKey: record.key)
            return true
        }
    }

    public func clearUnreadableEntry(rawEntry: String) {
        lock.withLock {
            guard case .parsed(let existingValid, let unreadable) = readRawStateLocked() else { return }
            guard let idx = unreadable.firstIndex(where: { $0.rawCanonical == rawEntry }) else { return }
            var remainingUnreadable = unreadable
            remainingUnreadable.remove(at: idx)
            if existingValid.isEmpty && remainingUnreadable.isEmpty {
                rawBytes = nil
            } else {
                rawBytes = PendingSubmissionCodec.encode(valid: existingValid, preservedRaw: remainingUnreadable.map(\.raw))
            }
        }
    }

    public func retainInMemoryFallback(_ record: PendingSubmissionRecord) {
        lock.withLock {
            inMemoryFallback[record.key] = record
        }
    }

    private func validEntriesLocked() -> [PendingSubmissionRecord] {
        let disk: [PendingSubmissionRecord]
        if case .parsed(let valid, _) = readRawStateLocked() {
            disk = valid
        } else {
            disk = []
        }
        return PendingSubmissionLogic.mergeValidEntries(diskValid: disk, fallback: inMemoryFallback)
    }

    private func readRawStateLocked() -> DecodedPendingStore {
        guard let rawBytes else { return .parsed(valid: [], unreadable: []) }
        return PendingSubmissionCodec.decodeAll(rawBytes)
    }
}
