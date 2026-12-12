import ChainCore
import Foundation
import XCTest

final class JupiterRouteTests: XCTestCase {
    let vault = JupiterWire.vault

    private func unpack(_ wire: String) -> [ResolvedInstruction] {
        wire.split(separator: "\n").map { line in
            let fields = line.split(separator: " ").map(String.init)
            return .init(programId: fields[0], accounts: fields.dropFirst(2).map { key in
                .init(pubkey: String(key.dropFirst(2)), isSigner: key.first == "s", isWritable: key.prefix(2).last == "w")
            }, dataHex: fields[1])
        }
    }

    func testDirectAndRoutedSDKWire() throws {
        for (wire, names, compact, venues) in [
            (JupiterWire.direct, JupiterWire.directTables, JupiterWire.directCompact, [SwapVenue.one]),
            (JupiterWire.routed, JupiterWire.routedTables, JupiterWire.routedCompact, [SwapVenue.byreal, .raydium])
        ] {
            let instructions = unpack(wire)
            let swap = try JupiterSwap.authenticate(instructions, vault: vault, form: .wire)
            XCTAssertEqual(swap.instructions, instructions)
            XCTAssertEqual(swap.venues, venues)
            XCTAssertEqual(swap.sell, .usdc)
            XCTAssertEqual(swap.buy, .sol)
            XCTAssertEqual(swap.amount, 2_000_000)
            XCTAssertEqual(swap.slippageBps, 150)
            let expected: UInt64 = venues.count == 1 ? 32_438_799 : 32_455_418
            XCTAssertEqual(swap.quoted, expected)
            XCTAssertEqual(swap.minimum, expected * 9850 / 10_000)
            XCTAssertTrue(swap.closesWrapped)
            if case .swap(let action) = try swap.decoded.actions.first {
                XCTAssertEqual(action.sellAmount.value, "2")
                XCTAssertEqual(action.minBuyAmount.value, swap.buy.text(swap.minimum))
            } else { XCTFail("Expected one swap") }

            var seen: Set<String> = [vault]
            let keys = instructions.flatMap(\.accounts).map(\.pubkey).filter { seen.insert($0).inserted }
            let tables = names.enumerated().map { i, name in
                LookupTableAccount(
                    address: name, authority: nil, deactivationSlot: String(UInt64.max), lastExtendedSlot: 0,
                    lastExtendedSlotStartIndex: 0,
                    addresses: keys.enumerated().filter { $0.offset % names.count == i }.map(\.element)
                )
            }
            let built = try StoredMessageCodec.compile(
                vault: vault, blockhash: DecodePrograms.system, instructions: instructions, lookupTables: tables
            )
            XCTAssertEqual(built.compactHex, compact)
            let stored = try StoredMessageCodec.decompile(built.message, lookupTables: tables)
            XCTAssertEqual(try JupiterSwap.authenticate(stored, vault: vault, form: .stored), swap)
            XCTAssertThrowsError(try JupiterSwap.authenticate(stored, vault: vault, form: .wire))
            XCTAssertTrue(try createDecoderRegistry().decodeResolved(instructions).actions.contains { $0.kind == "unknown" })
        }
    }

    func testRejectsUnreviewedProgramsAccountsAuthorityAndPrivileges() throws {
        for wire in [JupiterWire.direct, JupiterWire.routed] {
            let original = unpack(wire)
            let swap = original[1]
            func reject(_ altered: ResolvedInstruction) {
                var copy = original
                copy[1] = altered
                XCTAssertThrowsError(try JupiterSwap.authenticate(copy, vault: vault, form: .wire))
            }
            reject(.init(programId: DecodePrograms.system, accounts: swap.accounts, dataHex: swap.dataHex))
            reject(.init(programId: swap.programId, accounts: swap.accounts + [swap.accounts[0]], dataHex: swap.dataHex))
            for index in [1, 2, 3, 5, 7, 9, 11, 16, 18, swap.accounts.count - 1] {
                var keys = swap.accounts
                let old = keys[index]
                keys[index] = .init(pubkey: vault, isSigner: !old.isSigner, isWritable: old.isWritable)
                reject(.init(programId: swap.programId, accounts: keys, dataHex: swap.dataHex))
            }
            XCTAssertThrowsError(try JupiterSwap.authenticate(original + [original[0]], vault: vault, form: .wire))
            XCTAssertThrowsError(try JupiterSwap.authenticate(original, vault: SwapAsset.usdc.mint, form: .wire))
        }
    }

    // Same G-S1 accounts expressed using the v2 header and route shares.
    func testV2DirectAndSharedRejectPositiveSlippageFeeAndRedirection() throws {
        for shared in [false, true] {
            var wire = unpack(shared ? JupiterWire.routed : JupiterWire.direct)
            let old = wire[1].accounts
            let keys: [ResolvedAccountMeta]
            let hex: String
            if shared {
                keys = Array(old[1...8]) + [old[0], old[0], old[11], old[12]] + Array(old.dropFirst(13))
                hex = "d19853937cfed8e90280841e0000000000fa3aef0100000000960000000000020000009c102700011a10270102"
            } else {
                let mint = ResolvedAccountMeta(pubkey: SwapAsset.usdc.mint, isSigner: false, isWritable: false)
                keys = [old[1], old[2], old[3], mint, old[5], old[0], old[0], old[6], old[7], old[8]] + Array(old.dropFirst(9))
                hex = "bb64facc31c4af1480841e00000000000ffaee0100000000960000000000010000003010270001"
            }
            wire[1] = .init(programId: JupiterSwap.program, accounts: keys, dataHex: hex)
            let swap = try JupiterSwap.authenticate(wire, vault: vault, form: .wire)
            XCTAssertEqual(swap.instructions, wire)
            XCTAssertEqual(swap.venues.count, shared ? 2 : 1)
            var data = try ByteCodec.hexDecode(hex)
            data[shared ? 29 : 28] = 1
            wire[1] = .init(programId: JupiterSwap.program, accounts: keys, dataHex: ByteCodec.hexEncode(data))
            XCTAssertThrowsError(try JupiterSwap.authenticate(wire, vault: vault, form: .wire))
            var redirected = keys
            redirected[shared ? 5 : 7] = keys[shared ? 4 : 1]
            wire[1] = .init(programId: JupiterSwap.program, accounts: redirected, dataHex: hex)
            XCTAssertThrowsError(try JupiterSwap.authenticate(wire, vault: vault, form: .wire))
        }
    }

    func testRefusesFeeSplitWrongTagTrailingBytesAndOtherCloseRecipient() throws {
        let original = unpack(JupiterWire.direct)
        let swap = original[1]
        for index in [0, 8, 12, 13, 14, 15, 33, 34, 35] {
            var data = try ByteCodec.hexDecode(swap.dataHex)
            if index == data.count { data.append(0) } else { data[index] ^= 1 }
            var altered = original
            altered[1] = .init(programId: swap.programId, accounts: swap.accounts, dataHex: ByteCodec.hexEncode(data))
            XCTAssertThrowsError(try JupiterSwap.authenticate(altered, vault: vault, form: .wire))
        }
        var close = original
        var metas = close[2].accounts
        metas[1] = .init(pubkey: SwapAsset.usdc.mint, isSigner: false, isWritable: true)
        close[2] = .init(programId: DecodePrograms.token, accounts: metas, dataHex: "09")
        XCTAssertThrowsError(try JupiterSwap.authenticate(close, vault: vault, form: .wire))
        let wrapped = try JupiterSwap.authenticate(Array(original.dropLast()), vault: vault, form: .wire)
        XCTAssertEqual(wrapped.buy, .wrapped)
        XCTAssertFalse(wrapped.closesWrapped)
    }

    func testMinimumIsExactAndNeverOverstated() throws {
        XCTAssertEqual(try JupiterSwap.floor(32_438_799, bps: 150), 31_952_217)
        XCTAssertEqual(try JupiterSwap.floor(.max, bps: 50), 18_354_510_353_341_003_856)
        XCTAssertThrowsError(try JupiterSwap.floor(1, bps: 100))
        XCTAssertThrowsError(try JupiterSwap.floor(2, bps: 10_001))
    }

    func testBuildAPIAccountLayoutsAndSplitControl() throws {
        let taker = JupiterBuildWire.vault
        for (wire, legs) in [
            (JupiterBuildWire.direct, [SwapVenue.one]),
            (JupiterBuildWire.routed, [SwapVenue.byreal, .raydium]),
            (JupiterBuildWire.raydium, [SwapVenue.raydiumUSDC])
        ] {
            let instructions = unpack(wire)
            let result = try JupiterSwap.authenticate(instructions, vault: taker, form: .wire)
            XCTAssertEqual(result.venues, legs)
            XCTAssertEqual(result.instructions, instructions)
            XCTAssertEqual(result.slippageBps, 50)
            XCTAssertEqual(result.buy, .sol)
            for leg in legs { XCTAssertEqual(try SwapVenue.verified(label: leg.label, pool: leg.pool), leg) }
        }
        XCTAssertThrowsError(try SwapVenue.verified(label: "1DEX", pool: SwapVenue.raydium.pool))
        XCTAssertThrowsError(try JupiterSwap.authenticate(unpack(JupiterBuildWire.split), vault: taker, form: .wire))
    }

    func testSOLInputMustTransferTheExactAtomsBeforeSyncAndClose() throws {
        let taker = JupiterBuildWire.vault
        var instructions = unpack(JupiterBuildWire.split)
        let original = instructions[4]
        let keys = Array(original.accounts.prefix(10)) + Array(original.accounts.dropFirst(22))
        instructions[4] = .init(
            programId: original.programId, accounts: keys,
            dataHex: "bb64facc31c4af148096980000000000a4c8080000000000320000000000010000001a10270001"
        )
        let result = try JupiterSwap.authenticate(instructions, vault: taker, form: .wire)
        XCTAssertEqual(result.sell, .sol)
        XCTAssertEqual(result.buy, .usdc)
        XCTAssertEqual(result.amount, 10_000_000)
        XCTAssertEqual(result.instructions, instructions)
        let transfer = instructions[1]
        instructions[1] = .init(programId: transfer.programId, accounts: transfer.accounts, dataHex: "020000008196980000000000")
        XCTAssertThrowsError(try JupiterSwap.authenticate(instructions, vault: taker, form: .wire))
        instructions[1] = transfer
        instructions.remove(at: 2)
        XCTAssertThrowsError(try JupiterSwap.authenticate(instructions, vault: taker, form: .wire))
    }
}
