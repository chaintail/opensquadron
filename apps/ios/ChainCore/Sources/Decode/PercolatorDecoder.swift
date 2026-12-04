import Foundation

/// Percolator Round-4 instruction decoder (`EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB`),
/// pinned by `packages/vectors/out/decode-percolator/ix.json`.
///
/// Pure local decoding: no network client, server state or account cache participates.
/// RefreshLeg (op 10), NETTED trades (mode 4), multi-leg baskets, unbounded prices and altered
/// account privileges return `nil` so `DecoderRegistry` keeps the lossless `unknown` envelope.
public enum PercolatorDecoder {
    public static let programId = DecodePrograms.percolator
    public static let dex = "6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn"
    public static let matcher = "D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7"
    public static let lp = "FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ"
    public static let matcherContext = "WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD"
    public static let usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

    public static let markets: [String: String] = [
        "4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp": "BTC",
        "74R9JRiAPgt1J7Aq9UVS2uhzY8hNds6J5tEjGwqAbB16": "ETH",
    ]

    public static let usdcAsset = AssetRef(
        mint: AssetMint(rawValue: usdcMint)!,
        symbol: "USDC",
        decimals: 6
    )

    private static let opInitPortfolio: UInt8 = 5
    private static let opDepositCollateral: UInt8 = 6
    private static let opWithdrawCollateral: UInt8 = 7
    private static let opTrade: UInt8 = 11
    private static let opCloseAccount: UInt8 = 19
    private static let opTradeWithMatcher: UInt8 = 23

    private static let cacheLock = NSLock()
    private static var cachedDexVaultPda: String?

    public static func dexVaultPda(core: EmbeddedCore? = nil) throws -> String {
        if core == nil {
            cacheLock.lock()
            if let cached = cachedDexVaultPda {
                cacheLock.unlock()
                return cached
            }
            cacheLock.unlock()
        }
        let derived = try DecodePda.findProgramAddress(
            seeds: [Data("dvlt".utf8), try DecodeBytes.decodePublicKey(dex)],
            programId: programId,
            core: core
        )
        if core == nil {
            cacheLock.lock()
            cachedDexVaultPda = derived
            cacheLock.unlock()
        }
        return derived
    }

    /// Decoder variant that projects bilateral op-11 trades onto the non-counterparty portfolio,
    /// so a vault sitting on the short side displays its own side and portfolio address.
    public static func bilateral(
        counterpartyPortfolio: String,
        core: EmbeddedCore? = nil
    ) throws -> InstructionDecoder {
        try DecodeBytes.decodePublicKey(counterpartyPortfolio)
        return { ix, context in
            try decode(ix, context: context, bilateralCounterparty: counterpartyPortfolio, core: core)
        }
    }

    public static func decode(
        _ ix: Ix,
        context _: DecodeContext = DecodeContext(),
        bilateralCounterparty: String? = nil,
        core: EmbeddedCore? = nil
    ) throws -> DecodeResult? {
        guard ix.programId.value == programId else {
            return nil
        }
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        guard !bytes.isEmpty else {
            return nil
        }

        func matches(_ index: Int, signer: Bool, writable: Bool, expected: String? = nil) -> Bool {
            guard index >= 0 && index < ix.keys.count else { return false }
            let meta = ix.keys[index]
            return meta.isSigner == signer
                && meta.isWritable == writable
                && (expected == nil || meta.pubkey.value == expected)
        }

        var r = DecodeCursor(bytes)
        let op = try r.u8()

        if op == opCloseAccount,
           r.remaining == 0,
           ix.keys.count == 3,
           matches(0, signer: false, writable: true),
           matches(1, signer: true, writable: false),
           matches(2, signer: false, writable: true)
        {
            return DecodeFlags.action(
                .perpAccount(
                    DecodedActionPerpAccount(
                        venue: .percolator,
                        op: .close,
                        account: ix.keys[0].pubkey
                    )
                )
            )
        }

        guard matches(0, signer: false, writable: true, expected: dex) else {
            return nil
        }

        if op == opInitPortfolio,
           r.remaining == 0,
           ix.keys.count == 3,
           matches(1, signer: false, writable: true),
           matches(2, signer: true, writable: false)
        {
            return DecodeFlags.action(
                .perpAccount(
                    DecodedActionPerpAccount(
                        venue: .percolator,
                        op: .create,
                        account: ix.keys[1].pubkey
                    )
                )
            )
        }

        if (op == opDepositCollateral || op == opWithdrawCollateral),
           r.remaining == 8,
           ix.keys.count == 7,
           matches(1, signer: false, writable: true),
           matches(2, signer: true, writable: false)
        {
            let expectedAta = try DecodePda.associatedTokenAddress(
                owner: ix.keys[2].pubkey.value,
                mint: usdcMint,
                tokenProgram: DecodePrograms.token,
                core: core
            )
            let vault = try dexVaultPda(core: core)
            guard matches(3, signer: false, writable: true, expected: expectedAta),
                  matches(4, signer: false, writable: false, expected: usdcMint),
                  matches(5, signer: false, writable: true, expected: vault),
                  matches(6, signer: false, writable: false, expected: DecodePrograms.token)
            else {
                return nil
            }
            let amount = try r.u64()
            try r.end()
            return DecodeFlags.action(
                .perpCollateral(
                    DecodedActionPerpCollateral(
                        venue: .percolator,
                        direction: op == opDepositCollateral ? .deposit : .withdraw,
                        asset: usdcAsset,
                        amount: try Exact(try DecodeBytes.formatRawAmount(amount, decimals: 6)),
                        account: ix.keys[1].pubkey
                    )
                )
            )
        }

        if op == opTrade,
           r.remaining == 17,
           ix.keys.count == 6,
           matches(1, signer: false, writable: true),
           matches(2, signer: false, writable: true),
           matches(3, signer: true, writable: false),
           matches(4, signer: false, writable: true),
           matches(5, signer: true, writable: false)
        {
            let mode = try r.u8()
            let quantity = try r.u64()
            let price = try r.u64()
            try r.end()
            guard let market = markets[ix.keys[1].pubkey.value],
                  mode <= 1, quantity != 0, price != 0
            else {
                return nil
            }
            let longPortfolio = ix.keys[2].pubkey
            let shortPortfolio = ix.keys[4].pubkey
            let side: Side
            let account: Address
            if let counterparty = bilateralCounterparty {
                if longPortfolio.value == counterparty {
                    guard shortPortfolio.value != counterparty else { return nil }
                    side = .short
                    account = shortPortfolio
                } else if shortPortfolio.value == counterparty {
                    side = .long
                    account = longPortfolio
                } else {
                    return nil
                }
            } else {
                side = .long
                account = longPortfolio
            }
            return try buildTrade(mode: mode, market: market, side: side, quantity: quantity, price: price, account: account)
        }

        if op == opTradeWithMatcher,
           r.remaining == 19,
           ix.keys.count >= 7,
           matches(1, signer: false, writable: true),
           matches(2, signer: true, writable: false),
           matches(3, signer: false, writable: true, expected: lp),
           matches(4, signer: false, writable: false, expected: matcher),
           matches(5, signer: false, writable: true, expected: matcherContext),
           matches(6, signer: false, writable: true)
        {
            let legCount = try r.u8()
            guard legCount == 1 else { return nil }
            for index in 7..<ix.keys.count {
                guard matches(index, signer: false, writable: false) else { return nil }
            }
            let uniqueKeys = Set(ix.keys.map { $0.pubkey.value })
            guard uniqueKeys.count == ix.keys.count else { return nil }

            let mode = try r.u8()
            let takerIsLong = try r.u8()
            let quantity = try r.u64()
            let price = try r.u64()
            try r.end()

            guard let market = markets[ix.keys[6].pubkey.value],
                  mode <= 1, takerIsLong <= 1, quantity != 0, price != 0
            else {
                return nil
            }
            // CLOSE keeps the position-side bit meaning: 1 reduces a long, 0 reduces a short.
            let side: Side = (takerIsLong == 1) ? .long : .short
            return try buildTrade(mode: mode, market: market, side: side, quantity: quantity, price: price, account: ix.keys[1].pubkey)
        }

        return nil
    }

    private static func buildTrade(
        mode: UInt8,
        market: String,
        side: Side,
        quantity: UInt64,
        price: UInt64,
        account: Address
    ) throws -> DecodeResult {
        let sizeBase = try Exact(try DecodeBytes.formatRawAmount(quantity, decimals: 6))
        let limitPrice = try Exact(try DecodeBytes.formatRawAmount(price, decimals: 6))
        if mode == 0 {
            return DecodeFlags.action(
                .perpOpen(
                    DecodedActionPerpOpen(
                        venue: .percolator,
                        market: market,
                        side: side,
                        sizeBase: sizeBase,
                        sizeUsd: nil,
                        collateral: nil,
                        limitPrice: limitPrice,
                        settle: .sync,
                        account: account
                    )
                )
            )
        }
        return DecodeFlags.action(
            .perpClose(
                DecodedActionPerpClose(
                    venue: .percolator,
                    market: market,
                    side: side,
                    sizeBase: sizeBase,
                    sizeUsd: nil,
                    collateral: nil,
                    limitPrice: limitPrice,
                    settle: .sync,
                    account: account
                )
            )
        )
    }
}
