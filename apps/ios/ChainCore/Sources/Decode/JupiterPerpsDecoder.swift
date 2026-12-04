import Foundation

/// Published Jupiter Perps market-request decoder (`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`),
/// pinned by `packages/vectors/out/decode-jupiter/ix.json`.
///
/// Recognizes complete open, full-close and partial-close requests for the pinned SOL, BTC and ETH
/// custodies. Swaps, referrals, collateral-only requests, substituted accounts/mints/privileges,
/// invalid enum/option/bool tags and trailing bytes fail closed to `unknown`.
public enum JupiterPerpsDecoder {
    public static let programId = DecodePrograms.jupiterPerps
    public static let pool = "5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq"
    public static let usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    public static let usdcCustody = "G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa"

    public static let custodies: [String: String] = [
        "SOL": "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz",
        "BTC": "5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm",
        "ETH": "AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn",
    ]

    public static let custodyMints: [String: String] = [
        "SOL": "So11111111111111111111111111111111111111112",
        "BTC": "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
        "ETH": "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
    ]

    private static let increaseDiscriminator: [UInt8] = [184, 85, 199, 24, 105, 171, 156, 56]
    private static let decreaseDiscriminator: [UInt8] = [74, 198, 195, 86, 193, 99, 1, 79]

    private static let cacheLock = NSLock()
    private static var cachedPerpetualsPda: String?
    private static var cachedEventAuthorityPda: String?

    private static func perpetualsPda(core: EmbeddedCore?) throws -> String {
        if core == nil {
            cacheLock.lock()
            if let cached = cachedPerpetualsPda {
                cacheLock.unlock()
                return cached
            }
            cacheLock.unlock()
        }
        let derived = try DecodePda.findProgramAddress(
            seeds: [Data("perpetuals".utf8)],
            programId: programId,
            core: core
        )
        if core == nil {
            cacheLock.lock()
            cachedPerpetualsPda = derived
            cacheLock.unlock()
        }
        return derived
    }

    private static func eventAuthorityPda(core: EmbeddedCore?) throws -> String {
        if core == nil {
            cacheLock.lock()
            if let cached = cachedEventAuthorityPda {
                cacheLock.unlock()
                return cached
            }
            cacheLock.unlock()
        }
        let derived = try DecodePda.findProgramAddress(
            seeds: [Data("__event_authority".utf8)],
            programId: programId,
            core: core
        )
        if core == nil {
            cacheLock.lock()
            cachedEventAuthorityPda = derived
            cacheLock.unlock()
        }
        return derived
    }

    private static func positionPda(
        owner: String,
        custody: String,
        collateral: String,
        sideByte: UInt8,
        core: EmbeddedCore?
    ) throws -> String {
        try DecodePda.findProgramAddress(
            seeds: [
                Data("position".utf8),
                try DecodeBytes.decodePublicKey(owner),
                try DecodeBytes.decodePublicKey(pool),
                try DecodeBytes.decodePublicKey(custody),
                try DecodeBytes.decodePublicKey(collateral),
                Data([sideByte]),
            ],
            programId: programId,
            core: core
        )
    }

    private static func requestPda(
        position: String,
        counterBytes: [UInt8],
        requestChangeByte: UInt8,
        core: EmbeddedCore?
    ) throws -> String {
        try DecodePda.findProgramAddress(
            seeds: [
                Data("position_request".utf8),
                try DecodeBytes.decodePublicKey(position),
                Data(counterBytes),
                Data([requestChangeByte]),
            ],
            programId: programId,
            core: core
        )
    }

    public static func decode(_ ix: Ix, core: EmbeddedCore? = nil) throws -> DecodeResult? {
        guard ix.programId.value == programId, ix.keys.count == 16 else {
            return nil
        }

        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        var r = DecodeCursor(bytes)
        let discriminator = try r.take(8)
        let increase = (discriminator == increaseDiscriminator)
        if !increase && discriminator != decreaseDiscriminator {
            return nil
        }

        let first = try r.u64()
        let second = try r.u64()
        let sideTag: UInt8?
        if increase {
            sideTag = try r.u8()
        } else {
            sideTag = nil
        }
        let price = try r.u64()
        // Swaps, referrals and minimum-out options are outside this adapter's supported actions.
        if try r.option({ try $0.u64() }) != nil {
            return nil
        }
        let entirePosition: Bool?
        if increase {
            entirePosition = false
        } else {
            entirePosition = try r.option { try $0.bool() }
        }
        let counterBytes = try r.take(8)
        try r.end()

        guard price != 0 else {
            return nil
        }

        let owner = ix.keys[0].pubkey.value
        let position = ix.keys[4].pubkey.value
        let custody = ix.keys[7].pubkey.value
        let collateral = ix.keys[8].pubkey.value
        let mint = ix.keys[9].pubkey.value

        guard let market = custodies.first(where: { $0.value == custody })?.key else {
            return nil
        }

        var matchedSideByte: UInt8?
        for candidate: UInt8 in [1, 2] {
            let derived = try positionPda(
                owner: owner,
                custody: custody,
                collateral: collateral,
                sideByte: candidate,
                core: core
            )
            if derived == position {
                matchedSideByte = candidate
                break
            }
        }
        guard let sideByte = matchedSideByte else {
            return nil
        }
        if increase && sideTag != sideByte {
            return nil
        }

        let isShort = (sideByte == 2)
        let expectedCollateral = isShort ? usdcCustody : custody
        let expectedMint = isShort ? usdcMint : custodyMints[market]
        guard collateral == expectedCollateral, mint == expectedMint else {
            return nil
        }

        let request = try requestPda(
            position: position,
            counterBytes: counterBytes,
            requestChangeByte: increase ? 1 : 2,
            core: core
        )
        let ownerAta = try DecodePda.associatedTokenAddress(
            owner: owner,
            mint: mint,
            tokenProgram: DecodePrograms.token,
            core: core
        )
        let requestAta = try DecodePda.associatedTokenAddress(
            owner: request,
            mint: mint,
            tokenProgram: DecodePrograms.token,
            core: core
        )
        let perpetuals = try perpetualsPda(core: core)
        let eventAuthority = try eventAuthorityPda(core: core)

        let expectedAddresses = [
            owner,
            ownerAta,
            perpetuals,
            pool,
            position,
            request,
            requestAta,
            custody,
            collateral,
            mint,
            programId,
            DecodePrograms.token,
            DecodePrograms.associatedToken,
            DecodePrograms.system,
            eventAuthority,
            programId,
        ]
        for (index, meta) in ix.keys.enumerated() {
            let expectedSigner = (index == 0)
            let expectedWritable = (index == 0 || index == 1 || index == 5 || index == 6 || (increase && index == 4))
            if meta.pubkey.value != expectedAddresses[index]
                || meta.isSigner != expectedSigner
                || meta.isWritable != expectedWritable
            {
                return nil
            }
        }

        if increase {
            guard first != 0 && second != 0 else {
                return nil
            }
        } else {
            guard first == 0, let entire = entirePosition else {
                return nil
            }
            if entire ? (second != 0) : (second == 0) {
                return nil
            }
        }

        let side: Side = isShort ? .short : .long
        let limitPrice = try Exact(try DecodeBytes.formatRawAmount(price, decimals: 6))
        let positionAddress = try Address(position)

        if !increase {
            let sizeUsd: Exact?
            if entirePosition == true {
                sizeUsd = nil
            } else {
                sizeUsd = try Exact(try DecodeBytes.formatRawAmount(second, decimals: 6))
            }
            return DecodeFlags.action(
                .perpClose(
                    DecodedActionPerpClose(
                        venue: .jupiter,
                        market: market,
                        side: side,
                        sizeBase: nil,
                        sizeUsd: sizeUsd,
                        collateral: nil,
                        limitPrice: limitPrice,
                        settle: .keeper,
                        account: positionAddress
                    )
                )
            )
        }

        let collateralDecimals = isShort ? 6 : (market == "SOL" ? 9 : 8)
        let collateralSymbol = isShort ? "USDC" : market
        let collateralAsset = AssetRef(
            mint: try AssetMint(mint),
            symbol: collateralSymbol,
            decimals: Int64(collateralDecimals)
        )
        let collateralAmount = try Exact(try DecodeBytes.formatRawAmount(second, decimals: collateralDecimals))
        let sizeUsd = try Exact(try DecodeBytes.formatRawAmount(first, decimals: 6))
        return DecodeFlags.action(
            .perpOpen(
                DecodedActionPerpOpen(
                    venue: .jupiter,
                    market: market,
                    side: side,
                    sizeBase: nil,
                    sizeUsd: sizeUsd,
                    collateral: DecodedActionPerpOpenCollateral(asset: collateralAsset, amount: collateralAmount),
                    limitPrice: limitPrice,
                    settle: .keeper,
                    account: positionAddress
                )
            )
        )
    }
}
