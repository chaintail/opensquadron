import ChainCore
import Foundation

/// Builds only a zero-signature envelope for simulateTransaction. The wallet always receives
/// the separate vote or execute transaction produced by ChainCore.
enum VaultReviewSimulation {
    static func envelope(
        instructions: [ResolvedInstruction],
        tables: [LookupTableAccount],
        vault: String,
        payer: String,
        blockhash: String
    ) throws -> String {
        let invalid = SignPrepareError.refused("The vault instructions could not be simulated safely.")
        guard vault != payer, !instructions.isEmpty else { throw invalid }
        let compute = ResolvedInstruction(
            programId: SquadsInstructions.computeBudgetProgramId, accounts: [],
            dataHex: "02801a0600" // SetComputeUnitLimit, 400,000 units
        )
        // ChainCore compiles the supplied payer as the first writable signer. Use a
        // separate fee payer so fees never come out of the simulated vault balance.
        let compiled = try StoredMessageCodec.compile(
            vault: payer, blockhash: blockhash, instructions: [compute] + instructions,
            lookupTables: tables
        )
        let message = compiled.message
        let count = Int(message.numSigners)
        let readonlyOthers = message.accountKeys.count - count - Int(message.numWritableNonSigners)
        guard message.accountKeys.first == payer, message.accountKeys.prefix(count).contains(vault),
              message.numWritableSigners > 0, message.numWritableSigners <= message.numSigners,
              count <= 18, let readonly = UInt8(exactly: readonlyOthers),
              message.instructions.allSatisfy({ Int($0.programIdIndex) < message.accountKeys.count })
        else { throw invalid }
        var wire = Data()
        func length(_ count: Int) throws {
            guard count <= 1_232 else { throw invalid }
            if count < 128 {
                wire.append(UInt8(count))
            } else {
                wire.append(UInt8(count & 127) | 128)
                wire.append(UInt8(count >> 7))
            }
        }
        try length(count)
        wire.append(Data(repeating: 0, count: count * 64))
        wire.append(contentsOf: [
            0x80, message.numSigners, message.numSigners - message.numWritableSigners, readonly
        ])
        try length(message.accountKeys.count)
        for key in message.accountKeys { wire.append(try Base58.decodePublicKey(key)) }
        wire.append(try Base58.decodePublicKey(blockhash))
        try length(message.instructions.count)
        for ix in message.instructions {
            wire.append(ix.programIdIndex)
            try length(ix.accountIndexes.count)
            wire.append(contentsOf: ix.accountIndexes)
            try length(ix.data.count)
            wire.append(contentsOf: ix.data)
        }
        try length(message.addressTableLookups.count)
        for lookup in message.addressTableLookups {
            wire.append(try Base58.decodePublicKey(lookup.accountKey))
            try length(lookup.writableIndexes.count)
            wire.append(contentsOf: lookup.writableIndexes)
            try length(lookup.readonlyIndexes.count)
            wire.append(contentsOf: lookup.readonlyIndexes)
        }
        guard wire.count <= 1_232 else { throw invalid }
        return wire.base64EncodedString()
    }
}
