import Foundation

/// The Solana Clock sysvar as one endpoint states it (matches `Clock` in `@opensquadron/contracts`).
public struct RpcClock: Sendable, Equatable, Codable {
    public let slot: UInt64
    public let epoch: UInt64
    /// Seconds since the Unix epoch, as the runtime's Clock sysvar states it.
    public let unixTimestamp: Int64

    public init(slot: UInt64, epoch: UInt64, unixTimestamp: Int64) {
        self.slot = slot
        self.epoch = epoch
        self.unixTimestamp = unixTimestamp
    }
}

/// Verification evidence for a two-endpoint Clock read (matches `ClockRead.read` in `@opensquadron/contracts`).
public struct RpcClockReadEvidence: Sendable, Equatable, Codable {
    public let match: Bool
    public let endpoints: [String]
    public let slots: [UInt64]

    public init(match: Bool, endpoints: [String], slots: [UInt64]) {
        self.match = match
        self.endpoints = endpoints
        self.slots = slots
    }
}

/// The Clock sysvar read from both independent endpoints under the Clock agreement rule
/// (matches `ClockRead` in `@opensquadron/contracts`).
public struct RpcClockRead: Sendable, Equatable, Codable {
    /// The earlier of the two clocks, or `nil` when the two readings do not satisfy `clockAgreement`.
    public let clock: RpcClock?
    public let read: RpcClockReadEvidence

    public init(clock: RpcClock?, read: RpcClockReadEvidence) {
        self.clock = clock
        self.read = read
    }
}

/// Two-endpoint Clock sysvar parsing and agreement rule matching `packages/solana/src/clock.ts`.
public enum ClockAgreement {
    public static let clockSysvar = "SysvarC1ock11111111111111111111111111111111"
    public static let sysvarOwner = "Sysvar1111111111111111111111111111111111111"
    /// Largest context-slot or Clock `slot` gap any signing read accepts between its two endpoints.
    public static let maxSlotGap: UInt64 = 150
    /// Largest Clock `unix_timestamp` gap, in seconds, between the two endpoints of one clock read.
    public static let maxClockSecondsGap: Int64 = 150
    /// Upper JS safe integer bound (`2^53 - 1`), matching `packages/solana/src/clock.ts`.
    public static let maxSafeInteger: UInt64 = 9_007_199_254_740_991
    /// Lower JS safe integer bound (`-(2^53 - 1)`), matching `packages/solana/src/clock.ts`.
    public static let minSafeSignedInteger: Int64 = -9_007_199_254_740_991
    /// Upper JS safe integer bound (`2^53 - 1`) as signed 64-bit integer.
    public static let maxSafeSignedInteger: Int64 = 9_007_199_254_740_991

    /// Parses one endpoint's Clock account, or returns `nil` when it is not the 40-byte Clock sysvar.
    public static func clockOf(_ info: RpcAccountInfo?) -> RpcClock? {
        guard let info,
              info.address == clockSysvar,
              info.owner == sysvarOwner,
              !info.executable,
              let data = try? info.decodedData(),
              data.count == 40
        else {
            return nil
        }
        let bytes = [UInt8](data)
        let slot = readU64LE(bytes, offset: 0)
        let epoch = readU64LE(bytes, offset: 16)
        let unixTimestamp = readI64LE(bytes, offset: 32)
        guard slot <= maxSafeInteger,
              epoch <= maxSafeInteger,
              unixTimestamp >= minSafeSignedInteger,
              unixTimestamp <= maxSafeSignedInteger
        else {
            return nil
        }
        return RpcClock(slot: slot, epoch: epoch, unixTimestamp: unixTimestamp)
    }

    /// The rule that replaces byte equality for the Clock sysvar, which two honest endpoints read
    /// at different slots: both legs return the 40-byte Clock owned by the Sysvar program, their
    /// clock slots are at most `maxSlotGap` apart and their timestamps at most `maxClockSecondsGap`
    /// apart. The result is the clock with the earlier timestamp (breaking equal-timestamp ties by
    /// smaller-or-equal slot), so a "time has passed" decision taken on it holds on both endpoints.
    public static func agree(_ a: RpcAccountInfo?, _ b: RpcAccountInfo?) -> RpcClock? {
        guard let first = clockOf(a), let second = clockOf(b) else {
            return nil
        }
        let slotGap = first.slot >= second.slot ? first.slot - second.slot : second.slot - first.slot
        guard slotGap <= maxSlotGap else {
            return nil
        }
        let secondsGap = first.unixTimestamp >= second.unixTimestamp
            ? first.unixTimestamp - second.unixTimestamp
            : second.unixTimestamp - first.unixTimestamp
        guard secondsGap <= maxClockSecondsGap else {
            return nil
        }
        if first.unixTimestamp != second.unixTimestamp {
            return first.unixTimestamp < second.unixTimestamp ? first : second
        }
        return first.slot <= second.slot ? first : second
    }

    private static func readU64LE(_ bytes: [UInt8], offset: Int) -> UInt64 {
        var bits: UInt64 = 0
        for i in 0..<8 {
            bits |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return bits
    }

    private static func readI64LE(_ bytes: [UInt8], offset: Int) -> Int64 {
        Int64(bitPattern: readU64LE(bytes, offset: offset))
    }
}

/// Top-level mirror of `clockAgreement` in `packages/solana/src/clock.ts`.
public func clockAgreement(_ a: RpcAccountInfo?, _ b: RpcAccountInfo?) -> RpcClock? {
    ClockAgreement.agree(a, b)
}
