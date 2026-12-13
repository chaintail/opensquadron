@testable import ChainCore
import Foundation
import XCTest

struct JupiterExamples: Decodable {
    struct Env: Decodable { let multisig, vault, transactionIndex: String }
    struct Asset: Decodable { let dataB64, owner: String }
    struct Close: Decodable {
        let record: PerpPosition
        let data, compact: String
        let action: DecodedAction
    }
    struct Open: Decodable {
        struct Quote: Decodable {
            struct Request: Decodable { let notionalUsd, collateralUsd: String }
            let request: Request
            let expectedPrice, limitPrice, feeUsd, liquidationPrice, sizeBase: String
            let carryAprPct: String
        }
        let ratioPct: UInt8
        let leverage, compact: String
        let quote: Quote
        let action: DecodedAction
    }
    let at: Int64
    let env: Env
    let rows: [String: Asset]
    let close: [Close]
    let open: [Open]

    static func load() throws -> Self {
        let wire = Data(JupiterDeskVectors.wire.utf8)
        XCTAssertEqual(ByteCodec.sha256Hex(wire), "a491179e47ffd83ee396b12957c82ec96764a5f05054d259441e661ed207da9f")
        return try JSONDecoder().decode(Self.self, from: wire)
    }

    var accounts: [String: RpcAccountInfo] {
        Dictionary(uniqueKeysWithValues: rows.map { key, asset in
            (key, RpcAccountInfo(address: key, owner: asset.owner, lamports: "2400000",
                                 executable: false, dataB64: asset.dataB64, slot: 1_200))
        })
    }

    func account(_ sample: Close) -> RpcAccountInfo {
        RpcAccountInfo(address: sample.record.account.value, owner: JupiterPerpsDecoder.programId,
                       lamports: "1200000", executable: false, dataB64: sample.data, slot: 1_200)
    }

    func verify(terms: JupiterTerms, projection: JupiterEconomics, opening: Bool,
                compact: String, action: DecodedAction) throws {
        let index = try XCTUnwrap(UInt64(env.transactionIndex))
        let request = try JupiterRequest(
            market: terms.market, vault: env.vault, index: index, entering: opening,
            size: projection.size, margin: projection.margin, limit: terms.limit(opening: opening, bps: opening ? 50 : 100)
        )
        let payload = try StoredMessageCodec.compile(
            vault: env.vault, blockhash: SquadsPda.systemProgramId, instructions: [request.instruction]
        )
        XCTAssertEqual(try ByteCodec.hexDecode(XCTUnwrap(payload.compactHex)).base64EncodedString(), compact)
        let native = VaultProposalRequest(multisig: env.multisig, creator: ProposedPaymentBytes.creator,
                                          vaultIndex: 0, instructions: [request.instruction])
        let built = try VaultProposalBuilder.build(native, transactionIndex: env.transactionIndex, blockhash: PaymentWire.sol.blockhash)
        try request.check(built)
        XCTAssertEqual(built.decoded.actions, [action])
        XCTAssertEqual(built.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
        XCTAssertLessThanOrEqual(try ByteCodec.decodeCanonicalBase64(built.transaction.wireB64).count, 1_232)
    }
}

final class JupiterVenueTests: XCTestCase {
    func testAllSDKFullClosesUseCurrentSizeAndEveryExactMarketAndFee() throws {
        let examples = try JupiterExamples.load()
        XCTAssertEqual(examples.close.count, 6)
        for sample in examples.close {
            let p = sample.record
            let market = try JupiterMarket(symbol: p.symbol, side: p.side)
            let terms = try JupiterTerms(market: market, rows: examples.accounts, at: examples.at)
            let state = try JupiterHoldingState(examples.account(sample), owner: examples.env.vault, market: market)
            let row = try terms.projection(state)
            XCTAssertEqual(terms.mark.price.text(), p.markPrice.value)
            XCTAssertEqual(row.sizeBase, p.sizeBase.value)
            XCTAssertEqual(row.notionalUSD, p.notionalUsd.value)
            XCTAssertEqual(row.entryPrice, p.entryPrice.value)
            XCTAssertEqual(row.pnlUSD, p.unrealizedPnlUsd.value)
            XCTAssertEqual(row.accruedUSD, p.accruedFeesUsd?.value)
            XCTAssertEqual(row.tradingFeeUSD, p.closeFeeUsd?.value)
            XCTAssertEqual(row.equityUSD, p.equityUsd?.value)
            XCTAssertEqual(row.estimatedLiquidation, p.liquidationPrice.value)
            try examples.verify(terms: terms, projection: row, opening: false, compact: sample.compact, action: sample.action)
        }
    }

    func testSDKHedgePlannerStepsNotionalCollateralCarryAndLimit() throws {
        let examples = try JupiterExamples.load()
        let market = try JupiterMarket(symbol: "SOL", side: .short)
        let terms = try JupiterTerms(market: market, rows: examples.accounts, at: examples.at)
        XCTAssertEqual(examples.open.count, 3)
        for sample in examples.open {
            let q = sample.quote
            let steps = try XCTUnwrap(UInt8(sample.leverage)) * 2
            let row = try terms.hedge(held: 20_000_000_000, ratio: sample.ratioPct, leverageSteps: steps)
            XCTAssertEqual(row.sizeBase, q.sizeBase)
            XCTAssertEqual(row.entryPrice, q.expectedPrice)
            XCTAssertEqual(row.notionalUSD, q.request.notionalUsd)
            XCTAssertEqual(row.collateralUSD, q.request.collateralUsd)
            XCTAssertEqual(row.tradingFeeUSD, q.feeUsd)
            XCTAssertEqual(row.estimatedLiquidation, q.liquidationPrice)
            XCTAssertEqual("-" + row.borrowingAPR, q.carryAprPct)
            XCTAssertEqual(try terms.limit(opening: true, bps: 50).text(), q.limitPrice)
            try examples.verify(terms: terms, projection: row, opening: true, compact: sample.compact, action: sample.action)
        }
        XCTAssertThrowsError(try terms.hedge(held: 5_000_000, ratio: 100, leverageSteps: 4))
        XCTAssertThrowsError(try terms.hedge(held: 20_000_000_000, ratio: 101, leverageSteps: 4))
        XCTAssertThrowsError(try terms.hedge(held: 20_000_000_000, ratio: 25, leverageSteps: 7))
        XCTAssertThrowsError(try terms.hedge(held: UInt64.max, ratio: 50, leverageSteps: 4))
        XCTAssertThrowsError(try terms.limit(opening: true, bps: 51))
        XCTAssertThrowsError(try terms.limit(opening: false, bps: 101))
    }

    func testRejectsStaleFutureForeignOrDisabledMarketAndWrongPosition() throws {
        let examples = try JupiterExamples.load()
        let market = try JupiterMarket(symbol: "SOL", side: .short)
        let terms = try JupiterTerms(market: market, rows: examples.accounts, at: examples.at)
        XCTAssertThrowsError(try JupiterTerms(market: market, rows: examples.accounts, at: examples.at + 5_001))
        XCTAssertThrowsError(try JupiterTerms(market: market, rows: examples.accounts, at: terms.mark.timestamp - 1))
        for (address, offset) in [(market.custody, 40), (terms.mark.source, 8), (market.collateral, 104),
                                  (market.custody, 202), (market.custody, 203), (JupiterPerpsDecoder.pool, 0)] {
            var accounts = examples.accounts
            let row = try XCTUnwrap(accounts[address])
            var data = try row.decodedData()
            data[offset] ^= 1
            accounts[address] = RpcAccountInfo(address: address, owner: row.owner, lamports: row.lamports,
                                              executable: false, dataB64: data.base64EncodedString(), slot: row.slot)
            XCTAssertThrowsError(try JupiterTerms(market: market, rows: accounts, at: examples.at)
                .hedge(held: 20_000_000_000, ratio: 25, leverageSteps: 2))
        }
        let account = examples.account(examples.close[0])
        XCTAssertThrowsError(try JupiterHoldingState(account, owner: examples.env.vault, market: market))
        XCTAssertThrowsError(try JupiterHoldingState(account, owner: examples.env.multisig, market: market))
        XCTAssertThrowsError(try JupiterMarket(symbol: "OTHER", side: .long))
    }

    func testIntegerMathNeverUsesAnApproximateMoneyType() throws {
        let value: JupiterUnits = 9_007_199_254_740_993_001
        XCTAssertEqual(value.text(), "9007199254740.993001")
        XCTAssertEqual(try (value * value).divided(by: value, .floor), value)
        XCTAssertThrowsError(try (value * 3).wire())
        XCTAssertThrowsError(try value.divided(by: 0, .floor))
        XCTAssertEqual(try JupiterUnits(5).divided(by: 2, .halfEven), 2)
        XCTAssertEqual(try JupiterUnits(7).divided(by: 2, .halfEven), 4)
        XCTAssertEqual(try JupiterUnits(16).powerCeil(over: 1, bits: 0x3fa0_0000), 32)
        XCTAssertEqual(try JupiterUnits(2).powerCeil(over: 1, bits: 0x3fa0_0000), 3)
        XCTAssertEqual(try JupiterUnits.scale(20).powerCeil(over: 1, bits: 0x4000_0000), .scale(40))
        XCTAssertThrowsError(try value.powerCeil(over: 1, bits: 0x7fc0_0000))
    }
}
