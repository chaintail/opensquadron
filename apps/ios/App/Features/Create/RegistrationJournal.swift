import ChainCore
import Foundation

struct RegistrationRecord: Codable, Equatable {
    let id: UUID
    let proof: SquadronCreationProof
    let name: String
    let signature: String?

    init(id: UUID = UUID(), proof: SquadronCreationProof, name: String, signature: String? = nil) {
        self.id = id
        self.proof = proof
        self.name = name
        self.signature = signature
    }

    func validate() throws {
        try proof.validate()
        guard RegistrationDraft.accepts(name: name) else { throw SquadronCreationError.receipt }
        if let signature {
            let bytes = try Base58.decodeSignature(signature)
            guard bytes.contains(where: { $0 != 0 }), Base58.encode(bytes) == signature else {
                throw SquadronCreationError.receipt
            }
        }
    }
}

enum RegistrationError: LocalizedError, Equatable {
    case storage, conflict, unsupported, changed, interrupted

    var errorDescription: String? {
        switch self {
        case .storage: return "The creation receipt is unavailable. Check device storage before trying again."
        case .conflict: return "Check the existing creation request before starting another."
        case .unsupported: return "Connect the wallet that will pay for the squadron."
        case .changed: return "The wallet or network changed. Start a new review."
        case .interrupted: return "The previous wallet request closed before submission. Review the details again."
        }
    }
}

/// One durable claim per connected wallet, shared across scenes. A second
/// screen cannot erase a live request or replace an unresolved signature.
@MainActor
final class RegistrationJournal {
    static let shared = RegistrationJournal()
    private let folder: URL?
    private var active: Set<UUID> = []

    init(folder: URL? = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
        .first?.appendingPathComponent("OpenSquadron/Registration", isDirectory: true)) {
        self.folder = folder
    }

    private func location(_ creator: String) throws -> URL {
        guard let folder else { throw RegistrationError.storage }
        let token = ByteCodec.sha256Hex(Data(creator.utf8))
        return folder.appendingPathComponent("\(token).json")
    }

    private func encoded(_ record: RegistrationRecord) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(record)
    }

    func load(creator: String) throws -> RegistrationRecord? {
        do {
            let data = try Data(contentsOf: location(creator))
            guard data.count <= 4_096 else { throw RegistrationError.storage }
            _ = try StrictJSON.parse(data)
            let record = try JSONDecoder().decode(RegistrationRecord.self, from: data)
            guard record.proof.creator == creator, try encoded(record) == data else { throw RegistrationError.storage }
            try record.validate()
            return record
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return nil
        } catch { throw RegistrationError.storage }
    }

    private func save(_ record: RegistrationRecord) throws {
        do {
            try record.validate()
            let file = try location(record.proof.creator)
            var folder = file.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            var options = URLResourceValues()
            options.isExcludedFromBackup = true
            try folder.setResourceValues(options)
            try encoded(record).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch { throw RegistrationError.storage }
    }

    func owns(_ record: RegistrationRecord) -> Bool { active.contains(record.id) }

    func begin(_ record: RegistrationRecord) throws {
        guard record.signature == nil, !owns(record), try load(creator: record.proof.creator) == nil else {
            throw RegistrationError.conflict
        }
        try save(record)
        active.insert(record.id)
    }

    func attach(signature: String, to record: RegistrationRecord) throws -> RegistrationRecord {
        guard owns(record), record.signature == nil, try load(creator: record.proof.creator) == record else {
            throw RegistrationError.conflict
        }
        let signed = RegistrationRecord(id: record.id, proof: record.proof, name: record.name, signature: signature)
        try save(signed)
        return signed
    }

    func release(_ record: RegistrationRecord) { active.remove(record.id) }

    func clear(_ record: RegistrationRecord) throws {
        guard try load(creator: record.proof.creator) == record else { throw RegistrationError.conflict }
        do { try FileManager.default.removeItem(at: location(record.proof.creator)) }
        catch { throw RegistrationError.storage }
        release(record)
    }
}
