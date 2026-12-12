import CryptoKit
import Foundation

/// Build through the embedded Squads SDK and independently verify the single
/// canonical v0 instruction before signing the ephemeral create-key slot.
struct SquadronCreationBuilder {
    let request: SquadronCreationRequest
    let treasury: String
    let createKey: String
    let multisig: String
    let vault: String

    init(_ request: SquadronCreationRequest, treasury: String, createKey: String) throws {
        let address = try SquadsPda.multisig(createKey: createKey).address
        let firstVault = try SquadsPda.vault(multisig: address, index: 0).address
        let config = try SquadsPda.programConfig().address
        let accounts = [
            request.creator, createKey, treasury, address, SquadsPda.programId, config, SquadsPda.systemProgramId, firstVault
        ]
        guard Set(accounts).count == accounts.count, SigningWalletKey.isValid(createKey),
              !request.members.contains(where: { $0.key == createKey })
        else { throw SquadronCreationError.transaction }
        self.request = request
        self.treasury = treasury
        self.createKey = createKey
        multisig = address
        vault = firstVault
    }

    /// No private key crosses an await, enters the review, or leaves CryptoKit.
    static func prepare(
        _ request: SquadronCreationRequest, treasury: String, blockhash: String,
        ephemeral: Curve25519.Signing.PrivateKey = Curve25519.Signing.PrivateKey()
    ) throws -> (builder: Self, transaction: UnsignedTransaction) {
        let builder = try Self(
            request, treasury: treasury, createKey: Base58.encode(ephemeral.publicKey.rawRepresentation)
        )
        let unsigned = try builder.unsigned(blockhash: blockhash)
        let message = try ByteCodec.hexDecode(unsigned.messageHex)
        let signature = try ephemeral.signature(for: message)
        return (builder, try builder.partial(unsigned, signature: signature))
    }

    /// On hold and on wallet return compile again from the approved public
    /// inputs, then restore and verify the existing second signature.
    func validate(_ transaction: UnsignedTransaction, blockhash: String) throws {
        let unsigned = try self.unsigned(blockhash: blockhash)
        guard transaction.signatures.count == 2,
              try partial(unsigned, signature: ByteCodec.hexDecode(transaction.signatures[1])) == transaction
        else { throw SquadronCreationError.transaction }
    }

    func unsigned(blockhash: String) throws -> UnsignedTransaction {
        let result = try ExecuteTransactionBuilder.buildMultisigCreateV2(
            blockhash: blockhash, treasury: treasury, configAuthority: nil, createKey: createKey,
            creator: request.creator, multisigPda: multisig, threshold: request.threshold,
            members: request.members, timeLock: request.timeLock, rentCollector: request.returnRentToVault ? vault : nil
        )
        try verify(result, blockhash: blockhash)
        return result
    }

    /// Check every header bit, key, signer and writable role, program index,
    /// account order, Borsh argument and length. Reject extra instructions,
    /// lookup tables, noncanonical lengths and trailing bytes.
    func verify(_ result: UnsignedTransaction, blockhash: String) throws {
        let keys = [
            request.creator, createKey, treasury, multisig, SquadsPda.programId,
            try SquadsPda.programConfig().address, SquadsPda.systemProgramId
        ]
        var message = Data([0x80, 2, 1, 3, 7])
        for key in keys { message.append(try Base58.decodePublicKey(key)) }
        message.append(try Base58.decodePublicKey(blockhash))
        message.append(contentsOf: [1, 4, 6, 5, 2, 3, 1, 0, 6])

        // Anchor multisig_create_v2, no config authority or memo.
        var body = Data([50, 221, 199, 93, 40, 245, 139, 233, 0])
        withUnsafeBytes(of: request.threshold.littleEndian) { body.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt32(request.members.count).littleEndian) { body.append(contentsOf: $0) }
        for member in request.members {
            body.append(try Base58.decodePublicKey(member.key))
            body.append(member.permissions.mask)
        }
        withUnsafeBytes(of: request.timeLock.littleEndian) { body.append(contentsOf: $0) }
        body.append(request.returnRentToVault ? 1 : 0)
        if request.returnRentToVault { body.append(try Base58.decodePublicKey(vault)) }
        body.append(0)
        if body.count < 128 {
            message.append(UInt8(body.count))
        } else {
            message.append(UInt8(body.count & 0x7f) | 0x80)
            message.append(UInt8(body.count >> 7))
        }
        message.append(body)
        message.append(0)
        let wire = Data([2]) + Data(repeating: 0, count: 128) + message
        guard wire.count <= 1_232, result.version == .v0, result.requiredSigners == [request.creator, createKey],
              result.squadsInstructions == ["multisig_create_v2"],
              result.signatures == Array(repeating: String(repeating: "0", count: 128), count: 2),
              result.byteLength == wire.count, result.messageHex == ByteCodec.hexEncode(message),
              result.wireHex == ByteCodec.hexEncode(wire), result.wireB64 == wire.base64EncodedString()
        else { throw SquadronCreationError.transaction }
    }

    private func partial(_ original: UnsignedTransaction, signature: Data) throws -> UnsignedTransaction {
        let key = try Curve25519.Signing.PublicKey(rawRepresentation: Base58.decodePublicKey(createKey))
        let message = try ByteCodec.hexDecode(original.messageHex)
        guard signature.count == 64, key.isValidSignature(signature, for: message) else {
            throw SquadronCreationError.signature
        }
        let wire = Data([2]) + Data(repeating: 0, count: 64) + signature + message
        return UnsignedTransaction(
            version: .v0, wireHex: ByteCodec.hexEncode(wire), wireB64: wire.base64EncodedString(),
            messageHex: original.messageHex, byteLength: wire.count, requiredSigners: original.requiredSigners,
            signatures: [original.signatures[0], ByteCodec.hexEncode(signature)],
            squadsInstructions: original.squadsInstructions
        )
    }
}
