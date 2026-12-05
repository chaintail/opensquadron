import Foundation

/// Validated Percolator RefreshLeg (op 10) fields.
public struct PercolatorRefresh: Sendable, Equatable {
    public let mode: String
    public let market: String
    public let account: String
    public let owner: String?

    public init(mode: String, market: String, account: String, owner: String? = nil) {
        self.mode = mode
        self.market = market
        self.account = account
        self.owner = owner
    }
}

/// Percolator Round-4 instruction decoder (`EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB`),
/// pinned by `packages/vectors/out/decode-percolator/ix.json` and `ven04.json`.
///
/// Pure local decoding: verified vault and portfolio context comes from two-endpoint device reads.
public enum PercolatorDecoder {
    public static let programId = DecodePrograms.percolator
    public static let dex = "6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn"
    public static let matcher = "D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7"
    public static let lp = "FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ"
    public static let matcherContext = "WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD"
    public static let usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

    public static let portfolioDataSize = 976
    public static let portfolioMagic: UInt32 = 0x4f4c4650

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
    private static let opRefreshLeg: UInt8 = 10
    private static let opTrade: UInt8 = 11
    private static let opCloseAccount: UInt8 = 19
    private static let opTradeWithMatcher: UInt8 = 23

    private static let cacheLock = NSLock()
    private static var cachedDexVaultPda: String?

    /// Validates a raw Percolator portfolio account for the pinned program and DEX, returning its
    /// owner address or nil if the account does not match the pinned portfolio layout.
    public static func parsePortfolioOwner(
        programOwner: String,
        executable: Bool,
        data: Data
    ) -> String? {
        guard !executable, programOwner == programId, data.count == portfolioDataSize else {
            return nil
        }
        let s = data.startIndex
        let magic = UInt32(data[s])
            | (UInt32(data[s + 1]) << 8)
            | (UInt32(data[s + 2]) << 16)
            | (UInt32(data[s + 3]) << 24)
        guard magic == portfolioMagic else {
            return nil
        }
        let accountDex = Base58.encode(Data(data[(s + 24)..<(s + 56)]))
        guard accountDex == dex else {
            return nil
        }
        return Base58.encode(Data(data[(s + 56)..<(s + 88)]))
    }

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

    /// Decode Percolator RefreshLeg (op 10) into its validated fields, supporting compiled message privileges.
    public static func decodeRefreshLeg(_ ix: Ix) -> PercolatorRefresh? {
        guard ix.programId.value == programId,
              let bytes = try? DecodeBytes.decodeCanonicalBase64(ix.dataB64),
              bytes.count == 2,
              bytes[0] == opRefreshLeg
        else {
            return nil
        }
        let flag = bytes[1]
        guard flag <= 2,
              isFixedAccount(ix, 0, writable: true, expected: dex),
              isFixedAccount(ix, 1, writable: true),
              let market = markets[ix.keys[1].pubkey.value],
              hasPrivileges(ix, 2, requireSigner: false, requireWritable: true)
        else {
            return nil
        }
        if flag == 1 {
            guard ix.keys.count == 4,
                  hasPrivileges(ix, 3, requireSigner: true, requireWritable: false)
            else {
                return nil
            }
            return PercolatorRefresh(
                mode: "forceHaircut",
                market: market,
                account: ix.keys[2].pubkey.value,
                owner: ix.keys[3].pubkey.value
            )
        }
        guard ix.keys.count == 3 else {
            return nil
        }
        return PercolatorRefresh(
            mode: flag == 0 ? "refresh" : "probeBankrupt",
            market: market,
            account: ix.keys[2].pubkey.value
        )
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
        context: DecodeContext = DecodeContext(),
        bilateralCounterparty: String? = nil,
        core: EmbeddedCore? = nil
    ) throws -> DecodeResult? {
        guard ix.programId.value == programId else {
            return nil
        }
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        if let expectedVault = context.vault {
            _ = try DecodeBytes.decodePublicKey(expectedVault)
        }
        guard !bytes.isEmpty else {
            return nil
        }

        var r = DecodeCursor(bytes)
        let op = try r.u8()

        if op == opCloseAccount,
           r.remaining == 0,
           ix.keys.count == 3,
           hasPrivileges(ix, 0, requireSigner: false, requireWritable: true),
           hasPrivileges(ix, 1, requireSigner: true, requireWritable: false),
           hasPrivileges(ix, 2, requireSigner: false, requireWritable: true),
           ix.keys[0].pubkey != ix.keys[1].pubkey,
           ix.keys[0].pubkey != ix.keys[2].pubkey
        {
            let portfolio = ix.keys[0].pubkey
            let authority = ix.keys[1].pubkey
            let recipient = ix.keys[2].pubkey
            // Until every client renders rentRecipient, accept closes only when rent returns to the vault.
            if recipient != authority {
                return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "closeRentRecipientNotVault")
            }
            if let expectedVault = context.vault {
                if authority.value != expectedVault || recipient.value != expectedVault {
                    return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "closeRentRecipientNotVault")
                }
                if !portfolioOwnerMatches(portfolio: portfolio.value, expectedOwner: expectedVault, context: context) {
                    return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "closeOwnerUnverified")
                }
            } else if !portfolioOwnerMatches(portfolio: portfolio.value, expectedOwner: authority.value, context: context) {
                return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "closeOwnerUnverified")
            }
            return DecodeFlags.action(
                .perpAccount(
                    DecodedActionPerpAccount(
                        venue: .percolator,
                        op: .close,
                        account: portfolio,
                        rentRecipient: recipient
                    )
                )
            )
        }

        guard isFixedAccount(ix, 0, writable: true, expected: dex) else {
            return nil
        }

        if op == opInitPortfolio,
           r.remaining == 0,
           ix.keys.count == 3,
           hasPrivileges(ix, 1, requireSigner: false, requireWritable: true),
           hasPrivileges(ix, 2, requireSigner: true, requireWritable: false)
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
           hasPrivileges(ix, 1, requireSigner: false, requireWritable: true),
           hasPrivileges(ix, 2, requireSigner: true, requireWritable: false)
        {
            let expectedAta = try DecodePda.associatedTokenAddress(
                owner: ix.keys[2].pubkey.value,
                mint: usdcMint,
                tokenProgram: DecodePrograms.token,
                core: core
            )
            let vault = try dexVaultPda(core: core)
            guard hasPrivileges(ix, 3, requireSigner: false, requireWritable: true, expected: expectedAta),
                  isFixedAccount(ix, 4, writable: false, expected: usdcMint),
                  isFixedAccount(ix, 5, writable: true, expected: vault),
                  isFixedAccount(ix, 6, writable: false, expected: DecodePrograms.token)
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

        if op == opRefreshLeg {
            guard let refresh = decodeRefreshLeg(ix) else {
                return nil
            }
            var extra: [String: String] = [
                "op": "refreshLeg",
                "mode": refresh.mode,
                "market": refresh.market,
                "account": refresh.account,
            ]
            if let owner = refresh.owner {
                extra["owner"] = owner
            }
            return DecodeFlags.unknown(
                instruction: ix,
                rawBytes: bytes,
                reason: "noContractAction",
                extraEvidence: extra
            )
        }

        if op == opTrade,
           r.remaining == 17,
           ix.keys.count == 6,
           isFixedAccount(ix, 1, writable: true),
           hasPrivileges(ix, 2, requireSigner: false, requireWritable: true),
           hasPrivileges(ix, 3, requireSigner: true, requireWritable: false),
           hasPrivileges(ix, 4, requireSigner: false, requireWritable: true),
           hasPrivileges(ix, 5, requireSigner: true, requireWritable: false)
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
            let longOwner = ix.keys[3].pubkey
            let shortPortfolio = ix.keys[4].pubkey
            let shortOwner = ix.keys[5].pubkey
            if longPortfolio == shortPortfolio {
                return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralAliasedPortfolio")
            }

            let vaultIsLong: Bool
            if let expectedVault = context.vault {
                let longIsVault = longOwner.value == expectedVault
                let shortIsVault = shortOwner.value == expectedVault
                if longIsVault && shortIsVault {
                    return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralVaultOwnsBothLegs")
                }
                if !longIsVault && !shortIsVault {
                    return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralVaultOwnsNeitherLeg")
                }
                if let counterparty = bilateralCounterparty {
                    let otherPortfolio = longIsVault ? shortPortfolio : longPortfolio
                    if otherPortfolio.value != counterparty {
                        return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralVaultOwnsNeitherLeg")
                    }
                }
                vaultIsLong = longIsVault
            } else if let counterparty = bilateralCounterparty {
                if longOwner == shortOwner {
                    return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralVaultOwnsBothLegs")
                }
                if shortPortfolio.value == counterparty {
                    vaultIsLong = true
                } else if longPortfolio.value == counterparty {
                    vaultIsLong = false
                } else {
                    return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralVaultOwnsNeitherLeg")
                }
            } else {
                return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralNoVault")
            }

            let otherOwner = vaultIsLong ? shortOwner.value : longOwner.value
            if context.squadronKeys.contains(otherOwner) {
                return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralSquadronCounterparty")
            }
            if !portfolioOwnerMatches(portfolio: longPortfolio.value, expectedOwner: longOwner.value, context: context)
                || !portfolioOwnerMatches(portfolio: shortPortfolio.value, expectedOwner: shortOwner.value, context: context)
            {
                return DecodeFlags.unknown(instruction: ix, rawBytes: bytes, reason: "bilateralOwnerUnverified")
            }

            let side: Side = vaultIsLong ? .long : .short
            let account = vaultIsLong ? longPortfolio : shortPortfolio
            let counterpartyAccount = vaultIsLong ? shortPortfolio : longPortfolio
            let counterpartySide: Side = vaultIsLong ? .short : .long
            return try buildTrade(
                mode: mode,
                market: market,
                side: side,
                quantity: quantity,
                price: price,
                account: account,
                counterpartyAccount: counterpartyAccount,
                counterpartySide: counterpartySide
            )
        }

        if op == opTradeWithMatcher,
           r.remaining == 19,
           ix.keys.count >= 7,
           hasPrivileges(ix, 1, requireSigner: false, requireWritable: true),
           hasPrivileges(ix, 2, requireSigner: true, requireWritable: false),
           isFixedAccount(ix, 3, writable: true, expected: lp),
           isFixedAccount(ix, 4, writable: false, expected: matcher),
           isFixedAccount(ix, 5, writable: true, expected: matcherContext),
           isFixedAccount(ix, 6, writable: true)
        {
            let legCount = try r.u8()
            guard legCount == 1 else { return nil }
            for index in 7..<ix.keys.count {
                guard !ix.keys[index].isSigner else { return nil }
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

    private static func hasPrivileges(
        _ ix: Ix,
        _ index: Int,
        requireSigner: Bool,
        requireWritable: Bool,
        expected: String? = nil
    ) -> Bool {
        guard index >= 0 && index < ix.keys.count else { return false }
        let meta = ix.keys[index]
        return (!requireSigner || meta.isSigner)
            && (!requireWritable || meta.isWritable)
            && (expected == nil || meta.pubkey.value == expected)
    }

    private static func isFixedAccount(
        _ ix: Ix,
        _ index: Int,
        writable: Bool,
        expected: String? = nil
    ) -> Bool {
        guard index >= 0 && index < ix.keys.count else { return false }
        let meta = ix.keys[index]
        return !meta.isSigner
            && meta.isWritable == writable
            && (expected == nil || meta.pubkey.value == expected)
    }

    private static func portfolioOwnerMatches(
        portfolio: String,
        expectedOwner: String,
        context: DecodeContext
    ) -> Bool {
        if let verifiedOwner = context.percolatorPortfolioOwners[portfolio] {
            return verifiedOwner == expectedOwner
        }
        return !context.requireVerifiedPortfolioOwners
    }

    private static func buildTrade(
        mode: UInt8,
        market: String,
        side: Side,
        quantity: UInt64,
        price: UInt64,
        account: Address,
        counterpartyAccount: Address? = nil,
        counterpartySide: Side? = nil
    ) throws -> DecodeResult {
        let sizeBase = try Exact(try DecodeBytes.formatRawAmount(quantity, decimals: 6))
        let limitPrice = try Exact(try DecodeBytes.formatRawAmount(price, decimals: 6))
        if mode == 0 {
            let counterparty: DecodedActionPerpOpenCounterparty?
            if let counterpartyAccount, let counterpartySide {
                counterparty = DecodedActionPerpOpenCounterparty(account: counterpartyAccount, side: counterpartySide)
            } else {
                counterparty = nil
            }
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
                        account: account,
                        counterparty: counterparty
                    )
                )
            )
        }
        let counterparty: DecodedActionPerpCloseCounterparty?
        if let counterpartyAccount, let counterpartySide {
            counterparty = DecodedActionPerpCloseCounterparty(account: counterpartyAccount, side: counterpartySide)
        } else {
            counterparty = nil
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
                    account: account,
                    counterparty: counterparty
                )
            )
        )
    }
}
