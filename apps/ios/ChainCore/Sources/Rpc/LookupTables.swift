import Foundation

/// Decoder for Solana Address Lookup Table accounts.
/// Signing-path callers must pass only accounts returned by a two-endpoint verified read.
public enum LookupTables {
    public static let programId = "AddressLookupTab1e1111111111111111111111111"
    private static let maxSafeSlot: UInt64 = 9_007_199_254_740_991

    public static func decode(_ account: RpcAccountInfo) throws -> LookupTableAccount {
        guard account.owner == programId && !account.executable else {
            throw RpcError.protocolViolation("Invalid lookup table owner")
        }
        let data: Data
        do {
            data = try account.decodedData()
        } catch {
            throw RpcError.protocolViolation("Invalid lookup table base64 data")
        }
        let bytes = [UInt8](data)
        guard bytes.count >= 56,
              (bytes.count - 56) % 32 == 0,
              (bytes.count - 56) / 32 <= 256,
              bytes[0] == 1, bytes[1] == 0, bytes[2] == 0, bytes[3] == 0
        else {
            throw RpcError.protocolViolation("Invalid lookup table layout")
        }

        let authorityTag = bytes[21]
        guard authorityTag == 0 || authorityTag == 1 else {
            throw RpcError.protocolViolation("Invalid lookup table authority option")
        }

        let count = (bytes.count - 56) / 32
        let startIndex = bytes[20]
        guard Int(startIndex) <= count else {
            throw RpcError.protocolViolation("Invalid lookup table start index")
        }

        let deactivationSlot = readU64LE(bytes, offset: 4)
        let lastExtendedSlot = readU64LE(bytes, offset: 12)
        guard lastExtendedSlot <= maxSafeSlot else {
            throw RpcError.protocolViolation("Lookup table slot exceeds safe range")
        }

        do {
            try Base58.decodePublicKey(account.address)
        } catch {
            throw RpcError.protocolViolation("Invalid lookup table address")
        }

        let authority: String? = authorityTag == 0
            ? nil
            : Base58.encode(Data(bytes[22..<54]))

        var addresses: [String] = []
        addresses.reserveCapacity(count)
        for i in 0..<count {
            let start = 56 + i * 32
            addresses.append(Base58.encode(Data(bytes[start..<(start + 32)])))
        }

        return LookupTableAccount(
            address: account.address,
            authority: authority,
            deactivationSlot: String(deactivationSlot),
            lastExtendedSlot: lastExtendedSlot,
            lastExtendedSlotStartIndex: startIndex,
            addresses: addresses
        )
    }

    private static func readU64LE(_ bytes: [UInt8], offset: Int) -> UInt64 {
        var value: UInt64 = 0
        for i in 0..<8 {
            value |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return value
    }
}
