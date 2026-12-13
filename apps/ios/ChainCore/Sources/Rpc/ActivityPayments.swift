import Foundation

/// Observed payment instructions are distinct from net balance changes. A
/// create only records intent. An execute lists the direct Squads CPIs, and
/// omits nested rent funding from the payment list.
public struct ActivityPayments: Equatable, Sendable {
    public enum Operation: Equatable, Sendable { case proposed, executed }
    public let operation: Operation
    public let summary: VaultPaymentSummary

    static func groups(instructions: [JSONValue], accounts: [String], meta: JSONValue, checkedData: [Data]? = nil) -> [Self] {
        func instructionData(_ ix: JSONValue, _ index: Int) -> Data? {
            if let checkedData { return checkedData.indices.contains(index) ? checkedData[index] : nil }
            guard let encoded = ix["data"]?.stringValue, encoded.utf8.count <= 1_700 else { return nil }
            return try? Base58.decode(encoded)
        }
        return instructions.enumerated().compactMap { index, ix in
            guard key(ix["programIdIndex"], accounts) == SquadsPda.programId,
                  let bytes = instructionData(ix, index), bytes.count >= 8 else { return nil }
            let prefix = ByteCodec.hexEncode(Data(bytes.prefix(8)))
            if prefix == discriminator("vault_transaction_create"),
               let first = ix["accounts"]?.arrayValue?.first, let multisig = key(first, accounts) {
                return try? proposed(bytes, multisig: multisig)
            }
            if prefix == discriminator("vault_transaction_execute") {
                return try? executed(index: index, meta: meta, accounts: accounts)
            }
            return nil
        }
    }

    private static func discriminator(_ name: String) -> String {
        String(ByteCodec.sha256Hex(Data("global:\(name)".utf8)).prefix(16))
    }

    private static func key(_ index: JSONValue?, _ keys: [String]) -> String? {
        guard let text = index?.numberLexeme, let i = Int(text), String(i) == text,
              keys.indices.contains(i) else { return nil }
        return keys[i]
    }

    private static func proposed(_ data: Data, multisig: String) throws -> Self? {
        var reader = DecodeCursor(Array(data.dropFirst(8)))
        let index = try reader.u8()
        guard try reader.u8() == 0 else { return nil }
        let count = Int(try reader.u32())
        let message = try StoredMessages.parse(Data(reader.take(count)), encoding: .compact)
        switch try reader.u8() {
        case 0: break
        case 1:
            let size = Int(try reader.u32())
            _ = try reader.take(size)
        default: return nil
        }
        try reader.end()
        let vault = try SquadsPda.vault(multisig: multisig, index: index).address
        guard message.accountKeys.first == vault, message.numSigners == 1, message.numWritableSigners == 1,
              message.addressTableLookups.isEmpty else { return nil }
        let decoded = try StoredMessages.decode(message, context: DecodeContext(vault: vault))
        guard let summary = VaultPaymentSummary(decoded.actions), summary.grouped else { return nil }
        return Self(operation: .proposed, summary: summary)
    }

    private static func executed(index: Int, meta: JSONValue, accounts: [String]) throws -> Self? {
        let matches = meta["innerInstructions"]?.arrayValue?.filter { $0["index"] == .int(index) }
        guard let matches, matches.count == 1,
              let rows = matches[0]["instructions"]?.arrayValue, rows.count <= 256 else { return nil }
        var direct: [ResolvedInstruction] = []
        for row in rows {
            guard let height = row["stackHeight"]?.numberLexeme.flatMap(Int.init), height >= 2 else { return nil }
            guard height == 2 else { continue }
            guard let program = key(row["programIdIndex"], accounts), let indexes = row["accounts"]?.arrayValue,
                  indexes.count <= 256, let encoded = row["data"]?.stringValue, encoded.utf8.count <= 1_700 else { return nil }
            // JSON transaction metadata does not supply CPI signer or writable
            // flags. This decoder is for historical instruction amounts only.
            let keys = try indexes.map { value -> ResolvedAccountMeta in
                guard let address = key(value, accounts) else { throw ActivityReadError.malformed }
                return ResolvedAccountMeta(pubkey: address, isSigner: false, isWritable: false)
            }
            direct.append(ResolvedInstruction(
                programId: program, accounts: keys, dataHex: ByteCodec.hexEncode(try Base58.decode(encoded))
            ))
        }
        let decoded = try createDecoderRegistry().decodeResolved(direct)
        guard let summary = VaultPaymentSummary(decoded.actions), summary.grouped else { return nil }
        return Self(operation: .executed, summary: summary)
    }
}
