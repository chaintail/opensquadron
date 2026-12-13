import ChainCore
import Foundation
@testable import OpenSquadron

/// A private bank for iPhone flow tests. Each provider has the same oracle
/// clock. No transport in this fixture has a network fallback.
actor PositionAppBank: RpcTransport {
    typealias F = SendFixture
    typealias P = PositionExample

    private let common = SendRPC()
    let opening: Bool
    let member: String
    let mode: ProposalStatus?
    let keys: [String]
    let payload: Data
    let transaction, squad, active, approved: Data
    let programs: [String: String]
    let bump: UInt8
    let ticket: String
    let position: PerpPosition
    private var badEscrow = false, oldMarks = false, waiting = false
    private var clocks: [String: (provider: Bool, second: UInt64)] = [:]
    private(set) var sends = [String]()
    private(set) var scans = 0

    init(opening: Bool, member: String = F.creator, stored: ProposalStatus? = nil) throws {
        self.opening = opening
        self.member = member
        self.mode = stored
        let decoded = try StoredMessageCodec.decodeCompact(
            ByteCodec.decodeCanonicalBase64(opening ? P.increase : P.decrease)
        )
        guard let ix = decoded.resolvedInstructions.first else { throw JupiterPositionError.account }
        let list = ix.accounts.map(\.pubkey)
        keys = list
        let program = JupiterPerpsDecoder.programId
        let ixBytes = try ByteCodec.hexDecode(ix.dataHex)
        payload = ixBytes
        ticket = list[5]
        bump = try SquadsPda.findProgramAddress(seeds: [
            Data("position_request".utf8), Base58.decodePublicKey(list[4]), ixBytes.suffix(8), Data([opening ? 1 : 2])
        ], programId: program).bump
        var tx = try ByteCodec.decodeCanonicalBase64(P.prefix) + ByteCodec.hexDecode(decoded.storedBorshHex)
        var ms = try ByteCodec.decodeCanonicalBase64(P.squad)
        ms.replaceSubrange(100..<132, with: try Base58.decodePublicKey(member))
        tx.replaceSubrange(40..<72, with: try Base58.decodePublicKey(member))
        transaction = tx
        squad = ms
        active = try ByteCodec.decodeCanonicalBase64(P.active)
        approved = try ByteCodec.decodeCanonicalBase64(P.approved)
        position = try JSONDecoder().decode(PerpPosition.self, from: Data(P.summary.utf8))
        var programs = [String: String]()
        for address in [program, Self.doves] {
            programs[address] = try SquadsPda.findProgramAddress(
                seeds: [Base58.decodePublicKey(address)], programId: DecodePrograms.bpfUpgradeableLoader
            ).address
        }
        self.programs = programs
    }

    func changeEscrow() { badEscrow = true }
    func stale() { oldMarks = true }
    func queue() { waiting = true }
    func confirmStatus() async { await common.confirmStatus() }
    private static let doves = "DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e"
    private func rent(_ n: Int) -> UInt64 { UInt64(n + 128) * 6_960 }
    private func little(_ value: UInt64) -> Data {
        var x = value.littleEndian
        return withUnsafeBytes(of: &x) { Data($0) }
    }

    private func info(_ amount: UInt64, _ bytes: Data = Data(), _ owner: String = DecodePrograms.system,
                      program: Bool = false) -> JSONValue {
        .object(["lamports": .uint64(amount), "owner": .string(owner), "executable": .bool(program),
                 "data": .array([.string(bytes.base64EncodedString()), .string("base64")])])
    }

    private func account(_ key: String, after: Bool, secondary: Bool, at: UInt64) throws -> JSONValue {
        let venue = JupiterPerpsDecoder.programId
        let tokenRent = rent(165), recordRent = rent(312), positionRent = rent(216)
        switch key {
        case F.multisig:
            var data = squad
            if mode == nil && !after { data[78] = 0 }
            return info(9_000_000, data, SquadsPda.programId)
        case member:
            let cost = (mode == nil ? rent(transaction.count) + rent(active.count) : 0) + 5_000
            return info(50_000_000 - (after ? cost : 0))
        case F.vault:
            let cost = recordRent + tokenRent + (opening ? positionRent : 0)
            return info(20_000_000_000 - (after ? cost : 0))
        case F.tx where after || mode != nil:
            return info(rent(transaction.count), transaction, SquadsPda.programId)
        case F.proposal where after || mode != nil:
            var bytes = mode == .approved ? approved : active
            if mode == .active && after {
                bytes[58] = 1
                bytes.insert(contentsOf: try Base58.decodePublicKey(member), at: 62)
            }
            if mode == .approved && after { bytes[48] = 5 }
            return info(rent(bytes.count), bytes, SquadsPda.programId)
        case keys[9]:
            var data = Data(repeating: 0, count: 82)
            data[44] = 6
            data[45] = 1
            return info(rent(82), data, DecodePrograms.token)
        case keys[4]:
            guard !opening || after else { return .null }
            var data = try ByteCodec.decodeCanonicalBase64(P.position)
            if opening {
                data = Data(data.prefix(210)) + Data(repeating: 0, count: 6)
                data.resetBytes(in: 136..<152)
                data.resetBytes(in: 153..<209)
            }
            return info(positionRent, data, venue)
        case keys[1], keys[6]:
            let escrow = key == keys[6]
            guard !escrow || after else { return .null }
            let owner = escrow && !(badEscrow && secondary) ? keys[5] : F.vault
            var data = Data(repeating: 0, count: 165)
            data.replaceSubrange(0..<32, with: try Base58.decodePublicKey(keys[9]))
            data.replaceSubrange(32..<64, with: try Base58.decodePublicKey(owner))
            let locked = opening && after ? payload[16..<24].reversed().reduce(UInt64(0)) { ($0 << 8) | UInt64($1) } : 0
            data.replaceSubrange(64..<72, with: little(escrow ? locked : 2_000_000_000 - locked))
            data[108] = 1
            return info(tokenRent, data, DecodePrograms.token)
        case ticket where after:
            var data = Data([12,38,250,199,46,154,32,216])
            for i in [0,3,7,4,9] { data.append(try Base58.decodePublicKey(keys[i])) }
            data.append(little(at))
            data.append(little(0))
            data.append(payload[8..<24])
            data.append(contentsOf: [opening ? 1 : 2, 0, 2, 1])
            let offset = opening ? 25 : 24
            data.append(payload[offset..<(offset + 8)])
            data.append(contentsOf: [0,0,0,0])
            if opening { data.append(0) } else { data.append(contentsOf: [1,1]) }
            data.append(0)
            data.append(payload.suffix(8))
            data.append(bump)
            data.append(Data(repeating: 0, count: 312 - data.count))
            return info(recordRent, data, venue)
        case DecodePrograms.system: return info(1, Data(), "NativeLoader1111111111111111111111111111111", program: true)
        case DecodePrograms.token, DecodePrograms.associatedToken:
            return info(1, Data([1]), "BPFLoader2111111111111111111111111111111111", program: true)
        default:
            if let encoded = P.feeds[key] {
                var bytes = try ByteCodec.decodeCanonicalBase64(encoded)
                bytes.replaceSubrange(177..<185, with: little(at - (oldMarks ? 60 : 0)))
                return info(2_400_000, bytes, Self.doves)
            }
            if let encoded = P.venues[key] {
                var data = try ByteCodec.decodeCanonicalBase64(encoded)
                data.append(Data(repeating: 0, count: 2_000 - data.count))
                if key != JupiterPerpsDecoder.pool {
                    data.replaceSubrange(278..<286, with: little(at - 60))
                    data.replaceSubrange(896..<904, with: little(at - 60))
                }
                return info(2_400_000, data, venue)
            }
            if let address = programs[key] {
                let bytes = try Data([2,0,0,0]) + Base58.decodePublicKey(address)
                return info(1, bytes, DecodePrograms.bpfUpgradeableLoader, program: true)
            }
            if programs.values.contains(key) {
                return info(1, Data([3]) + Data(repeating: 0, count: 44), DecodePrograms.bpfUpgradeableLoader)
            }
            return .null
        }
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let request = try StrictJSON.parse(body)
        let params = request["params"]?.arrayValue ?? []
        let secondary = endpoint.host == "rpc.beta.test"
        let at = UInt64(Date().timeIntervalSince1970)
        func result(_ data: JSONValue) -> Data {
            StrictJSON.encodeData(.object(["jsonrpc": .string("2.0"), "id": request["id"] ?? .null, "result": data]))
        }
        func context(_ data: JSONValue) -> Data {
            result(.object(["context": .object(["slot": .int(1_200)]), "value": data]))
        }
        switch request["method"]?.stringValue {
        case "getMultipleAccounts":
            let keys = params.first?.arrayValue?.compactMap(\.stringValue) ?? []
            // The two fixture responses are one market observation, even if
            // their serialization straddles a wall-clock second.
            let list = keys.joined(separator: ",")
            let second: UInt64
            if let initial = clocks[list], initial.provider != secondary {
                second = initial.second
                clocks[list] = nil
            } else {
                second = at
                clocks[list] = (secondary, at)
            }
            return try context(.array(keys.map { try account($0, after: false, secondary: secondary, at: second) }))
        case "getProgramAccounts":
            scans += 1
            guard waiting, params.first?.stringValue == JupiterPerpsDecoder.programId else { return context(.array([])) }
            return try context(.array([.object([
                "pubkey": .string(ticket), "account": account(ticket, after: true, secondary: secondary, at: at)
            ])]))
        case "simulateTransaction":
            let keys = params.last?["accounts"]?["addresses"]?.arrayValue?.compactMap(\.stringValue)
            let rows = try keys?.map { try account($0, after: true, secondary: secondary, at: at) }
            return context(.object(["err": .null, "logs": .array([]), "accounts": rows.map(JSONValue.array) ?? .null]))
        case "sendTransaction":
            if let wire = params.first?.stringValue { sends.append(wire) }
            return result(.string(F.signature))
        default: return try await common.post(endpoint: endpoint, body: body)
        }
    }
}
