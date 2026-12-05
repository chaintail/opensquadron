import Foundation

/// Phoenix Eternal (`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`) and Ember
/// (`EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy`) instruction decoder, pinned by
/// `packages/vectors/out/decode-phoenix/{ix.json,withdraw-approval.json}`.
///
/// Pure local decoding: no network client, server state or account cache participates.
/// All raw u64 quantities, collateral amounts and tick prices use integer arithmetic and exact
/// decimal placement without floating-point conversion.
public enum PhoenixDecoder {
    public static let eternalProgramId = DecodePrograms.phoenixEternal
    public static let emberProgramId = DecodePrograms.phoenixEmber
    public static let emberState = "6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz"
    public static let logAuthority = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"
    public static let globalConfig = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"
    public static let perpAssetMap = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC"
    public static let usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    public static let canonicalMint = "PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A"
    public static let globalVault = "csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu"
    public static let emberVault = "FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq"
    public static let withdrawQueue = "3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K"
    public static let gtiHeader = "HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK"
    public static let atbHeader = "2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok"

    public static let usdcAsset = AssetRef(
        mint: AssetMint(rawValue: usdcMint)!,
        symbol: "USDC",
        decimals: 6
    )

    public enum ArenaKind: String, Sendable, Equatable, Hashable {
        case gti = "global_trader_index"
        case atb = "active_trader_buffer"
    }

    public struct MarketPin: Sendable, Equatable {
        public let symbol: String
        public let market: String
        public let assetId: Int
        public let tickSize: UInt64
        public let baseLotDecimals: Int
    }

    public static let marketPins: [String: MarketPin] = [
        "SOL": MarketPin(
            symbol: "SOL",
            market: "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2",
            assetId: 0,
            tickSize: 100,
            baseLotDecimals: 2
        ),
        "BTC": MarketPin(
            symbol: "BTC",
            market: "AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7",
            assetId: 1,
            tickSize: 100,
            baseLotDecimals: 4
        ),
        "ETH": MarketPin(
            symbol: "ETH",
            market: "9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88",
            assetId: 2,
            tickSize: 100,
            baseLotDecimals: 3
        ),
    ]

    private static let marketPinsByAddress: [String: MarketPin] = {
        Dictionary(uniqueKeysWithValues: marketPins.values.map { ($0.market, $0) })
    }()

    // Anchor-style 8-byte instruction discriminators matching Rise SDK 0.12.1.
    private static let eternalDepositFundsDisc: [UInt8] = [202, 39, 52, 211, 53, 20, 250, 88]
    private static let eternalWithdrawFundsDisc: [UInt8] = [241, 36, 29, 111, 208, 31, 104, 217]
    private static let eternalPlaceMarketOrderDisc: [UInt8] = [90, 118, 192, 252, 192, 99, 39, 145]
    private static let emberDepositDisc: [UInt8] = [242, 35, 198, 137, 82, 225, 242, 182]
    private static let emberWithdrawDisc: [UInt8] = [183, 18, 70, 156, 148, 109, 161, 34]

    private static let orderPacketIoc: UInt8 = 2
    private static let orderFlagNone: UInt8 = 0
    private static let orderFlagReduceOnly: UInt8 = 128

    private static let cacheLock = NSLock()
    private static var splineCache: [String: String] = [:]
    private static var arenaCache: [String: String] = [:]

    private struct ParsedSplApprove {
        let tokenAccount: Address
        let delegate: Address
        let delegateIsSigner: Bool
        let delegateIsWritable: Bool
        let owner: Address
        let amount: UInt64
        let mint: Address?
        let decimals: Int?
    }

    private struct ParsedEmberCall {
        let direction: DecodedActionPerpCollateralDirection
        let owner: String
        let amount: UInt64
    }

    private struct ParsedEternalCollateral {
        let direction: DecodedActionPerpCollateralDirection
        let trader: String
        let traderAccount: Address
        let amount: UInt64
    }

    private struct ParsedCreateAta {
        let owner: String
        let mint: String
        let action: DecodedActionTokenAccountCreate
    }

    // MARK: - PDA Derivations

    public static func splineCollectionAddress(
        market: String,
        programId: String = eternalProgramId,
        core: EmbeddedCore? = nil
    ) throws -> String {
        if core == nil && programId == eternalProgramId {
            cacheLock.lock()
            if let cached = splineCache[market] {
                cacheLock.unlock()
                return cached
            }
            cacheLock.unlock()
        }
        let derived = try DecodePda.findProgramAddress(
            seeds: [Data("spline".utf8), try DecodeBytes.decodePublicKey(market)],
            programId: programId,
            core: core
        )
        if core == nil && programId == eternalProgramId {
            cacheLock.lock()
            splineCache[market] = derived
            cacheLock.unlock()
        }
        return derived
    }

    public static func traderAddress(
        authority: String,
        traderPdaIndex: Int = 0,
        subaccountIndex: Int = 0,
        programId: String = eternalProgramId,
        core: EmbeddedCore? = nil
    ) throws -> String {
        guard (0...255).contains(traderPdaIndex) else {
            throw DecodeError.invalidCursorData("Trader PDA index must be in 0..255")
        }
        guard (0...100).contains(subaccountIndex) else {
            throw DecodeError.invalidCursorData("Trader subaccount index must be in 0..100")
        }
        return try DecodePda.findProgramAddress(
            seeds: [
                Data("trader".utf8),
                try DecodeBytes.decodePublicKey(authority),
                Data([UInt8(traderPdaIndex)]),
                Data([UInt8(subaccountIndex)]),
            ],
            programId: programId,
            core: core
        )
    }

    public static func arenaAddress(
        kind: ArenaKind,
        arenaIndex: Int,
        programId: String = eternalProgramId,
        core: EmbeddedCore? = nil
    ) throws -> String {
        guard (1...255).contains(arenaIndex) else {
            throw DecodeError.invalidCursorData("Additional arena index must be in 1..255")
        }
        let cacheKey = "\(kind.rawValue):\(arenaIndex)"
        if core == nil && programId == eternalProgramId {
            cacheLock.lock()
            if let cached = arenaCache[cacheKey] {
                cacheLock.unlock()
                return cached
            }
            cacheLock.unlock()
        }
        let derived = try DecodePda.findProgramAddress(
            seeds: [Data(kind.rawValue.utf8), Data([UInt8(arenaIndex)])],
            programId: programId,
            core: core
        )
        if core == nil && programId == eternalProgramId {
            cacheLock.lock()
            arenaCache[cacheKey] = derived
            cacheLock.unlock()
        }
        return derived
    }

    public static func associatedTokenAddress(
        owner: String,
        mint: String,
        tokenProgram: String = DecodePrograms.token,
        core: EmbeddedCore? = nil
    ) throws -> String {
        try DecodePda.associatedTokenAddress(
            owner: owner,
            mint: mint,
            tokenProgram: tokenProgram,
            core: core
        )
    }

    // MARK: - Public Decoding API

    /// Single-instruction decoder returning `nil` for unsupported or tampered layouts.
    public static func decode(
        _ instruction: Ix,
        context _: DecodeContext = DecodeContext(),
        core: EmbeddedCore? = nil
    ) throws -> DecodeResult? {
        let bytes = try validateEnvelope(instruction)
        return try decodeSingleBytes(instruction, data: bytes, core: core)
    }

    /// Decodes one Phoenix instruction with its associated risk flags (`TOKEN_DELEGATE_OR_CLOSE` on
    /// non-Ember delegates; `UNKNOWN_PROGRAM` with lossless raw bytes on unsupported or tampered
    /// instructions). Mirrors TypeScript `decodePhoenixInstruction` and Kotlin `PhoenixDecoder.decodeInstruction`.
    public static func decodeInstruction(
        _ instruction: Ix,
        core: EmbeddedCore? = nil
    ) throws -> DecodeResult {
        let bytes = try validateEnvelope(instruction)
        if let decoded = try decodeSingleBytes(instruction, data: bytes, core: core) {
            return decoded
        }
        return unknownResult(instruction, data: bytes)
    }

    /// Decodes a Phoenix instruction sequence, collapsing `[EmberDeposit, DepositFunds]` and
    /// `[Approve(EMBER_STATE), optional CreateUsdcAta, WithdrawFunds, EmberWithdraw]`.
    /// Any other delegate, wrong token account, excess approval or standalone approval raises
    /// `TOKEN_DELEGATE_OR_CLOSE`. Mirrors TypeScript `decodePhoenixInstructions` and Kotlin `PhoenixDecoder.decodeInstructions`.
    public static func decodeInstructions(
        _ instructions: [Ix],
        core: EmbeddedCore? = nil
    ) throws -> DecodeResult {
        try decodeSequence(instructions, fallback: nil, context: DecodeContext(), core: core)
    }

    /// Sequence-aware decoding through a caller-owned `DecoderRegistry`.
    public static func decodeAll(
        _ instructions: [Ix],
        registry: DecoderRegistry,
        context: DecodeContext = DecodeContext(),
        core: EmbeddedCore? = nil
    ) throws -> DecodeResult {
        try decodeSequence(instructions, fallback: registry, context: context, core: core)
    }

    /// Maps Phoenix Eternal and Ember custom program error codes to typed `SimReason` values.
    public static func explainError(_ code: Int) -> SimReason? {
        guard code >= 0 else { return nil }
        switch code {
        case 12289, 12293, 12294, 12305:
            return .staleOracle
        case 24578, 24582, 24589, 24590:
            return .priceBandPassed
        case 6028, 8201, 20481, 20484, 36865:
            return .insufficientFunds
        case 8193, 8449, 16385, 24580, 24581, 24588, 37123, 37126, 37136:
            return .venueRefusesFill
        case 257...271, 6000...6035, 16386, 16387, 16388, 24584:
            return .programError
        default:
            return nil
        }
    }

    // MARK: - Internal Decoding

    private static func decodeSingleBytes(
        _ ix: Ix,
        data: [UInt8],
        core: EmbeddedCore?
    ) throws -> DecodeResult? {
        switch ix.programId.value {
        case DecodePrograms.associatedToken:
            guard let parsed = try parseCreateAta(ix, data: data, allowedMints: [canonicalMint], core: core) else {
                return nil
            }
            return DecodeFlags.action(.tokenAccountCreate(parsed.action))

        case DecodePrograms.token:
            guard let approve = parseSplApprove(ix, data: data) else {
                return nil
            }
            if try isPinnedEmberWithdrawApproval(approve, core: core) {
                return DecodeFlags.action(
                    .perpCollateral(
                        DecodedActionPerpCollateral(
                            venue: .phoenix,
                            direction: .withdraw,
                            asset: usdcAsset,
                            amount: try Exact(try DecodeBytes.formatRawAmount(approve.amount, decimals: 6)),
                            account: try Address(try traderAddress(authority: approve.owner.value, core: core))
                        )
                    )
                )
            }
            return DecodeResult(
                actions: [
                    .tokenAuthority(
                        DecodedActionTokenAuthority(
                            op: .approve,
                            account: approve.tokenAccount,
                            to: approve.delegate
                        )
                    ),
                ],
                flags: [tokenDelegateFlag(approve)]
            )

        case emberProgramId:
            guard let ember = try parseEmberCall(ix, data: data, core: core) else {
                return nil
            }
            return DecodeFlags.action(
                .perpCollateral(
                    DecodedActionPerpCollateral(
                        venue: .phoenix,
                        direction: ember.direction,
                        asset: usdcAsset,
                        amount: try Exact(try DecodeBytes.formatRawAmount(ember.amount, decimals: 6)),
                        account: try Address(try traderAddress(authority: ember.owner, core: core))
                    )
                )
            )

        case eternalProgramId:
            if let collateral = try parseEternalCollateral(ix, data: data, core: core) {
                return DecodeFlags.action(
                    .perpCollateral(
                        DecodedActionPerpCollateral(
                            venue: .phoenix,
                            direction: collateral.direction,
                            asset: usdcAsset,
                            amount: try Exact(try DecodeBytes.formatRawAmount(collateral.amount, decimals: 6)),
                            account: collateral.traderAccount
                        )
                    )
                )
            }
            guard let orderAction = try parsePlaceMarketOrder(ix, data: data, core: core) else {
                return nil
            }
            return DecodeFlags.action(orderAction)

        default:
            return nil
        }
    }

    private static func decodeSequence(
        _ instructions: [Ix],
        fallback: DecoderRegistry?,
        context: DecodeContext,
        core: EmbeddedCore?
    ) throws -> DecodeResult {
        let rawData = try instructions.map { try validateEnvelope($0) }
        var actions: [DecodedAction] = []
        var flags: [RiskFlag] = []
        actions.reserveCapacity(instructions.count)
        var i = 0

        while i < instructions.count {
            let ix = instructions[i]
            let data = rawData[i]

            // Match Phoenix withdrawal sequence: Approve(EMBER_STATE) -> [CreateUsdcAta] -> WithdrawFunds -> EmberWithdraw.
            if ix.programId.value == DecodePrograms.token, let approve = parseSplApprove(ix, data: data) {
                let checkedMintMatchesContext: Bool
                if let mint = approve.mint, let known = context.assets[mint.value] {
                    checkedMintMatchesContext = (known.mint.value == mint.value && known.decimals == Int64(approve.decimals ?? -1))
                } else {
                    checkedMintMatchesContext = true
                }

                if checkedMintMatchesContext, try isPinnedEmberWithdrawApproval(approve, core: core) {
                    var cursor = i + 1
                    var optionalUsdcAta: DecodedActionTokenAccountCreate? = nil
                    var contextDisagreesOnAta = false

                    if cursor < instructions.count,
                       let maybeAta = try parseCreateAta(
                           instructions[cursor],
                           data: rawData[cursor],
                           allowedMints: [usdcMint],
                           core: core
                       ),
                       maybeAta.owner == approve.owner.value
                    {
                        let knownUsdc = context.assets[usdcMint]
                        if let knownUsdc, knownUsdc.mint.value != usdcMint {
                            contextDisagreesOnAta = true
                        } else {
                            let label = fallback != nil ? (knownUsdc?.symbol ?? usdcMint) : usdcMint
                            optionalUsdcAta = DecodedActionTokenAccountCreate(
                                detail: "Associated token account for \(label) owned by \(maybeAta.owner)"
                            )
                            cursor += 1
                        }
                    }

                    if !contextDisagreesOnAta && cursor + 1 < instructions.count {
                        let wf = try parseEternalCollateral(instructions[cursor], data: rawData[cursor], core: core)
                        let ew = try parseEmberCall(instructions[cursor + 1], data: rawData[cursor + 1], core: core)
                        if let wf, wf.direction == .withdraw, wf.trader == approve.owner.value,
                           let ew, ew.direction == .withdraw, ew.owner == approve.owner.value,
                           approve.amount == ew.amount,
                           wf.amount <= approve.amount
                        {
                            if let ataAction = optionalUsdcAta {
                                actions.append(.tokenAccountCreate(ataAction))
                            }
                            actions.append(
                                .perpCollateral(
                                    DecodedActionPerpCollateral(
                                        venue: .phoenix,
                                        direction: .withdraw,
                                        asset: usdcAsset,
                                        amount: try Exact(try DecodeBytes.formatRawAmount(ew.amount, decimals: 6)),
                                        account: wf.traderAccount
                                    )
                                )
                            )
                            i = cursor + 2
                            continue
                        }
                    }
                }

                // If ApproveChecked disagrees with verified context metadata in registry mode, fail closed via registry.
                if !checkedMintMatchesContext, let fallback {
                    let res = try fallback.decode(ix, context: context)
                    actions.append(contentsOf: res.actions)
                    flags.append(contentsOf: res.flags)
                    i += 1
                    continue
                }

                // Any non-Ember delegate, wrong account, excess approval, or standalone approval raises TOKEN_DELEGATE_OR_CLOSE.
                actions.append(
                    .tokenAuthority(
                        DecodedActionTokenAuthority(
                            op: .approve,
                            account: approve.tokenAccount,
                            to: approve.delegate
                        )
                    )
                )
                flags.append(tokenDelegateFlag(approve))
                i += 1
                continue
            }

            // Match Phoenix deposit pair: EmberDeposit + DepositFunds for the same owner and amount.
            if ix.programId.value == emberProgramId && i + 1 < instructions.count {
                if let ed = try parseEmberCall(ix, data: data, core: core), ed.direction == .deposit,
                   let df = try parseEternalCollateral(instructions[i + 1], data: rawData[i + 1], core: core),
                   df.direction == .deposit,
                   df.trader == ed.owner,
                   df.amount == ed.amount
                {
                    actions.append(
                        .perpCollateral(
                            DecodedActionPerpCollateral(
                                venue: .phoenix,
                                direction: .deposit,
                                asset: usdcAsset,
                                amount: try Exact(try DecodeBytes.formatRawAmount(df.amount, decimals: 6)),
                                account: df.traderAccount
                            )
                        )
                    )
                    i += 2
                    continue
                }
            }

            let single: DecodeResult
            if let fallback {
                single = try fallback.decode(ix, context: context)
            } else if let decoded = try decodeSingleBytes(ix, data: data, core: core) {
                single = decoded
            } else {
                single = unknownResult(ix, data: data)
            }
            actions.append(contentsOf: single.actions)
            flags.append(contentsOf: single.flags)
            i += 1
        }

        return DecodeResult(actions: actions, flags: flags)
    }

    // MARK: - Parsers

    /// Checks minimum required privileges so compiled Squads/Solana messages decode without rejecting promoted bits.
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

    /// Fixed program/state/mint/PDA accounts keep exact non-signer and writability flags.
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

    /// Fixed non-signer account whose writability may be promoted by another instruction in a compiled message.
    private static func isFixedNonSigner(
        _ ix: Ix,
        _ index: Int,
        requireWritable: Bool,
        expected: String? = nil
    ) -> Bool {
        guard index >= 0 && index < ix.keys.count else { return false }
        let meta = ix.keys[index]
        return !meta.isSigner
            && (!requireWritable || meta.isWritable)
            && (expected == nil || meta.pubkey.value == expected)
    }

    private static func validArenas(
        _ ix: Ix,
        start: Int,
        end: Int,
        core: EmbeddedCore?
    ) throws -> Bool {
        guard end - start >= 2,
              isFixedAccount(ix, start, writable: true, expected: gtiHeader)
        else {
            return false
        }
        var atbStart = -1
        for idx in (start + 1)..<end {
            if ix.keys[idx].pubkey.value == atbHeader {
                atbStart = idx
                break
            }
        }
        guard atbStart >= start + 1 else {
            return false
        }
        var seen = Set<String>()
        seen.reserveCapacity(end - start)
        for idx in start..<end {
            let meta = ix.keys[idx]
            guard !meta.isSigner, meta.isWritable, seen.insert(meta.pubkey.value).inserted else {
                return false
            }
        }
        for idx in (start + 1)..<atbStart {
            let arenaIndex = idx - start
            guard (1...255).contains(arenaIndex) else { return false }
            let expected = try arenaAddress(kind: .gti, arenaIndex: arenaIndex, core: core)
            guard ix.keys[idx].pubkey.value == expected else { return false }
        }
        for idx in (atbStart + 1)..<end {
            let arenaIndex = idx - atbStart
            guard (1...255).contains(arenaIndex) else { return false }
            let expected = try arenaAddress(kind: .atb, arenaIndex: arenaIndex, core: core)
            guard ix.keys[idx].pubkey.value == expected else { return false }
        }
        return true
    }

    private static func parseSplApprove(_ ix: Ix, data: [UInt8]) -> ParsedSplApprove? {
        guard ix.programId.value == DecodePrograms.token, !data.isEmpty else {
            return nil
        }
        let tag = data[0]
        if tag == 4 {
            guard data.count == 9,
                  ix.keys.count == 3,
                  isFixedAccount(ix, 0, writable: true),
                  hasPrivileges(ix, 1, requireSigner: false, requireWritable: false),
                  hasPrivileges(ix, 2, requireSigner: true, requireWritable: false)
            else {
                return nil
            }
            return ParsedSplApprove(
                tokenAccount: ix.keys[0].pubkey,
                delegate: ix.keys[1].pubkey,
                delegateIsSigner: ix.keys[1].isSigner,
                delegateIsWritable: ix.keys[1].isWritable,
                owner: ix.keys[2].pubkey,
                amount: readU64LE(data, offset: 1),
                mint: nil,
                decimals: nil
            )
        }
        if tag == 13 {
            guard data.count == 10,
                  ix.keys.count == 4,
                  isFixedAccount(ix, 0, writable: true),
                  isFixedNonSigner(ix, 1, requireWritable: false),
                  hasPrivileges(ix, 2, requireSigner: false, requireWritable: false),
                  hasPrivileges(ix, 3, requireSigner: true, requireWritable: false)
            else {
                return nil
            }
            return ParsedSplApprove(
                tokenAccount: ix.keys[0].pubkey,
                delegate: ix.keys[2].pubkey,
                delegateIsSigner: ix.keys[2].isSigner,
                delegateIsWritable: ix.keys[2].isWritable,
                owner: ix.keys[3].pubkey,
                amount: readU64LE(data, offset: 1),
                mint: ix.keys[1].pubkey,
                decimals: Int(data[9])
            )
        }
        return nil
    }

    private static func isPinnedEmberWithdrawApproval(
        _ parsed: ParsedSplApprove,
        core: EmbeddedCore?
    ) throws -> Bool {
        guard parsed.delegate.value == emberState,
              !parsed.delegateIsSigner,
              !parsed.delegateIsWritable,
              parsed.amount > 0
        else {
            return false
        }
        if let mint = parsed.mint {
            guard mint.value == canonicalMint, parsed.decimals == 6 else {
                return false
            }
        }
        let expectedAta = try associatedTokenAddress(owner: parsed.owner.value, mint: canonicalMint, core: core)
        return parsed.tokenAccount.value == expectedAta
    }

    private static func parseEmberCall(
        _ ix: Ix,
        data: [UInt8],
        core: EmbeddedCore?
    ) throws -> ParsedEmberCall? {
        guard ix.programId.value == emberProgramId, data.count >= 9, ix.keys.count == 8 else {
            return nil
        }
        let disc = Array(data[0..<8])
        let isDeposit = (disc == emberDepositDisc)
        let isWithdraw = !isDeposit && (disc == emberWithdrawDisc)
        guard isDeposit || isWithdraw else {
            return nil
        }

        let amount: UInt64
        if isDeposit {
            guard data.count == 16 else { return nil }
            amount = readU64LE(data, offset: 8)
        } else {
            // EmberWithdraw carries Option<u64>: only explicit Some(amount > 0) has a verifiable amount.
            guard data.count == 17, data[8] == 1 else { return nil }
            amount = readU64LE(data, offset: 9)
        }
        guard amount > 0 else { return nil }

        let owner = ix.keys[0].pubkey.value
        let usdcAta = try associatedTokenAddress(owner: owner, mint: usdcMint, core: core)
        let phoenixAta = try associatedTokenAddress(owner: owner, mint: canonicalMint, core: core)
        guard hasPrivileges(ix, 0, requireSigner: true, requireWritable: false),
              isFixedAccount(ix, 1, writable: false, expected: emberState),
              isFixedAccount(ix, 2, writable: false, expected: usdcMint),
              isFixedAccount(ix, 3, writable: true, expected: canonicalMint),
              isFixedAccount(ix, 4, writable: true, expected: usdcAta),
              isFixedAccount(ix, 5, writable: true, expected: phoenixAta),
              isFixedAccount(ix, 6, writable: true, expected: emberVault),
              isFixedAccount(ix, 7, writable: false, expected: DecodePrograms.token)
        else {
            return nil
        }
        return ParsedEmberCall(
            direction: isDeposit ? .deposit : .withdraw,
            owner: owner,
            amount: amount
        )
    }

    private static func parseEternalCollateral(
        _ ix: Ix,
        data: [UInt8],
        core: EmbeddedCore?
    ) throws -> ParsedEternalCollateral? {
        guard ix.programId.value == eternalProgramId, data.count == 16 else {
            return nil
        }
        let disc = Array(data[0..<8])
        let isDeposit = (disc == eternalDepositFundsDisc)
        let isWithdraw = !isDeposit && (disc == eternalWithdrawFundsDisc)
        guard isDeposit || isWithdraw else {
            return nil
        }

        let amount = readU64LE(data, offset: 8)
        guard amount > 0 else { return nil }

        guard isFixedAccount(ix, 0, writable: false, expected: eternalProgramId),
              isFixedAccount(ix, 1, writable: false, expected: logAuthority),
              isFixedAccount(ix, 2, writable: true, expected: globalConfig),
              hasPrivileges(ix, 3, requireSigner: true, requireWritable: false)
        else {
            return nil
        }

        let trader = ix.keys[3].pubkey.value
        let phoenixAta = try associatedTokenAddress(owner: trader, mint: canonicalMint, core: core)

        if isDeposit {
            guard ix.keys.count >= 10,
                  isFixedAccount(ix, 4, writable: true, expected: phoenixAta),
                  isFixedAccount(ix, 5, writable: true),
                  isFixedAccount(ix, 6, writable: true, expected: globalVault),
                  isFixedAccount(ix, 7, writable: false, expected: DecodePrograms.token),
                  try validArenas(ix, start: 8, end: ix.keys.count, core: core)
            else {
                return nil
            }
            return ParsedEternalCollateral(
                direction: .deposit,
                trader: trader,
                traderAccount: ix.keys[5].pubkey,
                amount: amount
            )
        }

        guard ix.keys.count >= 12,
              isFixedAccount(ix, 4, writable: true),
              isFixedAccount(ix, 5, writable: true, expected: perpAssetMap),
              isFixedAccount(ix, 6, writable: true, expected: globalVault),
              isFixedAccount(ix, 7, writable: true, expected: phoenixAta),
              isFixedAccount(ix, 8, writable: false, expected: DecodePrograms.token),
              try validArenas(ix, start: 9, end: ix.keys.count - 1, core: core),
              isFixedAccount(ix, ix.keys.count - 1, writable: true, expected: withdrawQueue)
        else {
            return nil
        }
        return ParsedEternalCollateral(
            direction: .withdraw,
            trader: trader,
            traderAccount: ix.keys[4].pubkey,
            amount: amount
        )
    }

    private static func parseCreateAta(
        _ ix: Ix,
        data: [UInt8],
        allowedMints: Set<String>,
        core: EmbeddedCore?
    ) throws -> ParsedCreateAta? {
        guard ix.programId.value == DecodePrograms.associatedToken,
              ix.keys.count == 6,
              data.count <= 1,
              (data.isEmpty || data[0] == 0 || data[0] == 1)
        else {
            return nil
        }
        let owner = ix.keys[2].pubkey.value
        let mint = ix.keys[3].pubkey.value
        guard allowedMints.contains(mint) else {
            return nil
        }
        let expectedAta = try associatedTokenAddress(owner: owner, mint: mint, core: core)
        let mintOk = (mint == canonicalMint)
            ? isFixedNonSigner(ix, 3, requireWritable: false, expected: mint)
            : isFixedAccount(ix, 3, writable: false, expected: mint)
        guard hasPrivileges(ix, 0, requireSigner: true, requireWritable: true),
              isFixedAccount(ix, 1, writable: true, expected: expectedAta),
              hasPrivileges(ix, 2, requireSigner: false, requireWritable: false),
              mintOk,
              isFixedAccount(ix, 4, writable: false, expected: DecodePrograms.system),
              isFixedAccount(ix, 5, writable: false, expected: DecodePrograms.token)
        else {
            return nil
        }
        return ParsedCreateAta(
            owner: owner,
            mint: mint,
            action: DecodedActionTokenAccountCreate(
                detail: "Associated token account for \(mint) owned by \(owner)"
            )
        )
    }

    private static func parsePlaceMarketOrder(
        _ ix: Ix,
        data: [UInt8],
        core: EmbeddedCore?
    ) throws -> DecodedAction? {
        guard ix.programId.value == eternalProgramId,
              ix.keys.count >= 10,
              data.count >= 9,
              Array(data[0..<8]) == eternalPlaceMarketOrderDisc,
              data[8] == orderPacketIoc
        else {
            return nil
        }

        let side: UInt8
        let price: UInt64
        let numBaseLots: UInt64
        let orderFlags: UInt8
        do {
            var r = DecodeCursor(Array(data[9...]))
            side = try r.u8()
            guard side == 0 || side == 1 else { return nil }
            guard let parsedPrice = try r.option({ try $0.u64() }), parsedPrice > 0 else { return nil }
            price = parsedPrice
            numBaseLots = try r.u64()
            guard numBaseLots > 0 else { return nil }
            guard try r.option({ try $0.u64() }) == nil else { return nil }
            _ = try r.u64() // minBaseLotsToFill
            _ = try r.u64() // minQuoteLotsToFill
            let selfTrade = try r.u8()
            guard selfTrade <= 2 else { return nil }
            _ = try r.option({ try $0.u64() }) // matchLimit
            _ = try r.take(16) // clientOrderId (u128)
            _ = try r.option({ try $0.u64() }) // lastValidSlot
            orderFlags = try r.u8()
            let cancelExisting = try r.u8()
            guard cancelExisting <= 1 else { return nil }
            guard orderFlags == orderFlagNone || orderFlags == orderFlagReduceOnly else { return nil }
            try r.end()
        } catch is DecodeError {
            return nil
        }

        let orderbook = ix.keys[ix.keys.count - 2].pubkey.value
        guard let pin = marketPinsByAddress[orderbook] else {
            return nil
        }
        let spline = try splineCollectionAddress(market: pin.market, core: core)
        guard isFixedAccount(ix, 0, writable: false, expected: eternalProgramId),
              isFixedAccount(ix, 1, writable: false, expected: logAuthority),
              isFixedAccount(ix, 2, writable: true, expected: globalConfig),
              hasPrivileges(ix, 3, requireSigner: true, requireWritable: false),
              isFixedAccount(ix, 4, writable: true),
              isFixedAccount(ix, 5, writable: true, expected: perpAssetMap),
              try validArenas(ix, start: 6, end: ix.keys.count - 2, core: core),
              isFixedAccount(ix, ix.keys.count - 2, writable: true, expected: pin.market),
              isFixedAccount(ix, ix.keys.count - 1, writable: true, expected: spline)
        else {
            return nil
        }

        let reduceOnly = (orderFlags == orderFlagReduceOnly)
        // Reduce-only orders trade opposite to the position side: a Bid closes a short; an Ask closes a long.
        let positionSide: Side = reduceOnly
            ? (side == 0 ? .short : .long)
            : (side == 0 ? .long : .short)
        let sizeBase = try Exact(try DecodeBytes.formatRawAmount(numBaseLots, decimals: pin.baseLotDecimals))
        let product = price.multipliedFullWidth(by: pin.tickSize)
        let limitPrice = try Exact(
            try formatU128Amount(high: product.high, low: product.low, decimals: 6 - pin.baseLotDecimals)
        )
        let account = ix.keys[4].pubkey

        if reduceOnly {
            return .perpClose(
                DecodedActionPerpClose(
                    venue: .phoenix,
                    market: pin.symbol,
                    side: positionSide,
                    sizeBase: sizeBase,
                    sizeUsd: nil,
                    collateral: nil,
                    limitPrice: limitPrice,
                    settle: .sync,
                    account: account
                )
            )
        }
        return .perpOpen(
            DecodedActionPerpOpen(
                venue: .phoenix,
                market: pin.symbol,
                side: positionSide,
                sizeBase: sizeBase,
                sizeUsd: nil,
                collateral: nil,
                limitPrice: limitPrice,
                settle: .sync,
                account: account
            )
        )
    }

    // MARK: - Helpers

    private static func tokenDelegateFlag(_ parsed: ParsedSplApprove) -> RiskFlag {
        DecodeFlags.danger(
            .TOKEN_DELEGATE_OR_CLOSE,
            evidence: [
                "account": parsed.tokenAccount.value,
                "delegate": parsed.delegate.value,
                "amount": String(parsed.amount),
            ]
        )
    }

    private static func unknownResult(_ ix: Ix, data: [UInt8]) -> DecodeResult {
        let phoenixProgram = (ix.programId.value == eternalProgramId || ix.programId.value == emberProgramId)
        return DecodeFlags.unknown(
            instruction: ix,
            rawBytes: data,
            reason: phoenixProgram ? "unsupportedOrMalformedInstruction" : "unregisteredProgram"
        )
    }

    private static func validateEnvelope(_ instruction: Ix) throws -> [UInt8] {
        let bytes = try DecodeBytes.decodeCanonicalBase64(instruction.dataB64)
        try DecodeBytes.decodePublicKey(instruction.programId.value)
        for meta in instruction.keys {
            try DecodeBytes.decodePublicKey(meta.pubkey.value)
        }
        return bytes
    }

    private static func readU64LE(_ bytes: [UInt8], offset: Int) -> UInt64 {
        var value: UInt64 = 0
        for i in 0..<8 {
            value |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return value
    }

    private static func decimalStringU128(high: UInt64, low: UInt64) -> String {
        if high == 0 {
            return String(low)
        }
        let base: UInt64 = 1_000_000_000
        var hi = high
        var lo = low
        var chunks: [UInt64] = []
        while hi != 0 {
            let (qHi, rHi) = hi.quotientAndRemainder(dividingBy: base)
            let (qLo, rem) = base.dividingFullWidth((high: rHi, low: lo))
            chunks.append(rem)
            hi = qHi
            lo = qLo
        }
        while lo != 0 {
            let (q, rem) = lo.quotientAndRemainder(dividingBy: base)
            chunks.append(rem)
            lo = q
        }
        guard let mostSignificant = chunks.popLast() else {
            return "0"
        }
        var result = String(mostSignificant)
        for chunk in chunks.reversed() {
            let text = String(chunk)
            if text.count < 9 {
                result.append(String(repeating: "0", count: 9 - text.count))
            }
            result.append(text)
        }
        return result
    }

    private static func formatU128Amount(high: UInt64, low: UInt64, decimals: Int) throws -> String {
        guard (0...255).contains(decimals) else {
            throw DecodeError.invalidCursorData("Invalid decimal count \(decimals)")
        }
        let rawText = decimalStringU128(high: high, low: low)
        if decimals == 0 {
            return rawText
        }
        let padCount = max(0, decimals + 1 - rawText.count)
        let padded = String(repeating: "0", count: padCount) + rawText
        let splitIndex = padded.index(padded.endIndex, offsetBy: -decimals)
        let whole = String(padded[..<splitIndex])
        var fraction = String(padded[splitIndex...])
        while fraction.last == "0" {
            fraction.removeLast()
        }
        return fraction.isEmpty ? whole : "\(whole).\(fraction)"
    }
}

public extension DecoderRegistry {
    /// Registers Phoenix Eternal and Ember decoders on a caller-owned registry.
    @discardableResult
    func registerPhoenix(core: EmbeddedCore? = nil) throws -> DecoderRegistry {
        try register(DecodePrograms.phoenixEternal) { ix, context in
            try PhoenixDecoder.decode(ix, context: context, core: core)
        }
        try register(DecodePrograms.phoenixEmber) { ix, context in
            try PhoenixDecoder.decode(ix, context: context, core: core)
        }
        return self
    }

    /// Decodes an instruction list through this registry with Phoenix withdrawal/deposit collapsing.
    func decodeAllWithPhoenix(
        _ instructions: [Ix],
        context: DecodeContext = DecodeContext(),
        core: EmbeddedCore? = nil
    ) throws -> DecodeResult {
        try PhoenixDecoder.decodeAll(instructions, registry: self, context: context, core: core)
    }
}
