@testable import ChainCore
import Foundation
import XCTest

final class SwapPoolTests: XCTestCase {
    func testSharedRouteDerivesEveryConcentratedPoolAndTickAddress() throws {
        let quote = try SwapExample.quote(SwapWire.shared)
        let swap = quote.swap
        let route = try XCTUnwrap(swap.instructions.first(where: { $0.programId == JupiterSwap.program }))
        let keys = route.accounts.map(\.pubkey)
        XCTAssertEqual(keys.count, 48)
        var accounts: [String: RpcAccountInfo] = [:]
        func put(_ key: String, _ program: String, _ bytes: Data, _ lamports: UInt64 = 1) {
            accounts[key] = RpcAccountInfo(
                address: key, owner: program, lamports: String(lamports), executable: false,
                dataB64: bytes.base64EncodedString(), slot: 1200
            )
        }
        // Start indices for the six independently derived PDAs in the shared
        // Byreal + Raydium SDK fixture. Stored i32 little-endian and seeded big-endian.
        let ticks: [(Int, Int32)] = [(27, 0), (28, -60), (29, -120), (43, -28_560), (45, -28_500), (46, -28_440)]
        for (index, start) in ticks {
            let venue: SwapVenue = index < 33 ? .byreal : .raydium
            var bytes = Data(repeating: 0, count: 8)
            bytes.append(try Base58.decodePublicKey(venue.pool))
            withUnsafeBytes(of: start.littleEndian) { bytes.append(contentsOf: $0) }
            put(keys[index], venue.program, bytes)
        }
        let raydium = SwapVenue.raydium
        var pool = Data(repeating: 0, count: 201)
        pool.append(try Base58.decodePublicKey(keys[41]))
        put(raydium.pool, raydium.program, pool)
        for index in [18, 19, 39, 40] {
            let proof = try XCTUnwrap(swap.tokenAccounts[keys[index]])
            let owner = try XCTUnwrap(proof.owner)
            var bytes = try Base58.decodePublicKey(proof.mint) + Base58.decodePublicKey(owner)
            let balance = UInt64(100_000_000)
            withUnsafeBytes(of: balance.littleEndian) { bytes.append(contentsOf: $0) }
            bytes.append(Data(repeating: 0, count: 165 - bytes.count))
            bytes[108] = 1
            if proof.mint == SwapAsset.wrapped.tokenMint { bytes[109] = 1 }
            put(keys[index], DecodePrograms.token, bytes, balance)
        }
        let result = try SwapAccounts.verifyPools(swap, accounts: accounts)
        XCTAssertEqual(result, Set([keys[26], keys[44]]))
        for (index, _) in ticks {
            let original = try XCTUnwrap(accounts[keys[index]])
            for at in [8, 40] {
                var bytes = try original.decodedData()
                bytes[at] ^= 1
                put(original.address, original.owner, bytes)
                XCTAssertThrowsError(try SwapAccounts.verifyPools(swap, accounts: accounts))
            }
            accounts[keys[index]] = original
        }
        put(keys[44], DecodePrograms.system, Data([1]))
        XCTAssertThrowsError(try SwapAccounts.verifyPools(swap, accounts: accounts))
        accounts[keys[44]] = nil
        pool[201] ^= 1
        put(raydium.pool, raydium.program, pool)
        XCTAssertThrowsError(try SwapAccounts.verifyPools(swap, accounts: accounts))
    }
}
