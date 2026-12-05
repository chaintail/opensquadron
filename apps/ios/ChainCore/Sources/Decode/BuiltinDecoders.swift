import Foundation

/// Core Solana instruction decoders: System (including durable-nonce warnings), SPL Token,
/// Token-2022 base instructions, Associated Token Account, ComputeBudget, Memo (all 3 IDs),
/// and authority-warning adapters for BPF Upgradeable Loader, Stake, and Vote.
///
/// System, ComputeBudget, Memo, Loader, Stake and Vote layouts follow the MIT describe port
/// adapted from Squads public-v4-client @ 02bbd7d4 (see LICENSE.public-v4-client).
internal enum BuiltinDecoders {
    private static let solAsset: AssetRef = {
        AssetRef(mint: AssetMint(rawValue: "SOL")!, symbol: "SOL", decimals: 9)
    }()

    private static func accountKey(_ ix: Ix, at index: Int) throws -> Address {
        guard index >= 0 && index < ix.keys.count else {
            throw DecodeError.invalidCursorData("Missing instruction account \(index)")
        }
        return ix.keys[index].pubkey
    }

    private static func optionalAccountKey(_ ix: Ix, at index: Int) -> Address? {
        guard index >= 0 && index < ix.keys.count else { return nil }
        return ix.keys[index].pubkey
    }

    // MARK: - System Program

    static func decodeSystem(_ ix: Ix, context _: DecodeContext) throws -> DecodeResult? {
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        var r = DecodeCursor(bytes)
        let tag = try r.u32()
        let account = try accountKey(ix, at: 0)

        func makeCreate(amount: UInt64, owner: String) throws -> DecodeResult {
            let newAccount = try accountKey(ix, at: 1)
            let solText = try DecodeBytes.formatRawAmount(amount, decimals: 9)
            return DecodeFlags.action(
                .accountCreate(
                    DecodedActionAccountCreate(
                        detail: "Create account \(newAccount.value), \(solText) SOL rent, owner \(owner)"
                    )
                )
            )
        }

        func makeTransfer(amount: UInt64, destinationIndex: Int) throws -> DecodeResult {
            let recipient = try accountKey(ix, at: destinationIndex)
            let solText = try DecodeBytes.formatRawAmount(amount, decimals: 9)
            return DecodeFlags.action(
                .transfer(
                    DecodedActionTransfer(
                        asset: solAsset,
                        from: account,
                        to: recipient,
                        amount: try Exact(solText)
                    )
                )
            )
        }

        func makeTakeover(assign: Bool, owner: String?, space: UInt64 = 0) throws -> DecodeResult {
            let target = owner.flatMap { $0 == DecodePrograms.system ? nil : $0 }
            let opName: String
            switch tag {
            case 1: opName = "Assign"
            case 8: opName = "Allocate"
            case 9: opName = "Allocate With Seed"
            default: opName = "Assign With Seed"
            }
            var flags: [RiskFlag] = []
            if target != nil || space != 0 {
                var evidence: [String: String] = [
                    "account": account.value,
                    "op": opName,
                ]
                if let target {
                    evidence["to"] = target
                }
                flags.append(DecodeFlags.danger(.VAULT_TAKEOVER, evidence: evidence))
            }
            let toAddress: Address?
            if assign {
                toAddress = try owner.map { try Address($0) }
            } else {
                toAddress = try target.map { try Address($0) }
            }
            return DecodeFlags.action(
                .systemTakeover(
                    DecodedActionSystemTakeover(
                        op: assign ? .assign : .allocate,
                        account: account,
                        to: toAddress
                    )
                ),
                flags: flags
            )
        }

        func makeNonceWarning(opName: String) -> DecodeResult {
            DecodeFlags.unknown(
                instruction: ix,
                rawBytes: bytes,
                reason: "unsupportedOrMalformedInstruction",
                extraFlags: [
                    DecodeFlags.danger(
                        .NONCE_USE,
                        evidence: [
                            "account": account.value,
                            "op": opName,
                        ]
                    ),
                ]
            )
        }

        let result: DecodeResult
        switch tag {
        case 0: // CreateAccount
            let amount = try r.u64()
            _ = try r.u64() // space
            let owner = try r.pubkeyString()
            try r.end()
            result = try makeCreate(amount: amount, owner: owner)

        case 1: // Assign
            let owner = try r.pubkeyString()
            try r.end()
            result = try makeTakeover(assign: true, owner: owner)

        case 2: // Transfer
            let amount = try r.u64()
            try r.end()
            result = try makeTransfer(amount: amount, destinationIndex: 1)

        case 3: // CreateAccountWithSeed
            _ = try r.pubkeyString() // base
            _ = try r.seed()
            let amount = try r.u64()
            _ = try r.u64() // space
            let owner = try r.pubkeyString()
            try r.end()
            result = try makeCreate(amount: amount, owner: owner)

        case 4: // AdvanceNonceAccount
            try r.end()
            result = makeNonceWarning(opName: "Advance Nonce")

        case 5: // WithdrawNonceAccount
            _ = try r.u64() // lamports
            try r.end()
            result = makeNonceWarning(opName: "Withdraw From Nonce")

        case 6: // InitializeNonceAccount
            _ = try r.pubkeyString() // authority
            try r.end()
            result = makeNonceWarning(opName: "Initialize Nonce")

        case 7: // AuthorizeNonceAccount
            _ = try r.pubkeyString() // newAuthority
            try r.end()
            result = makeNonceWarning(opName: "Authorize Nonce")

        case 8: // Allocate
            let space = try r.u64()
            try r.end()
            result = try makeTakeover(assign: false, owner: nil, space: space)

        case 9: // AllocateWithSeed
            _ = try r.pubkeyString() // base
            _ = try r.seed()
            let space = try r.u64()
            let owner = try r.pubkeyString()
            _ = try accountKey(ix, at: 1) // base account
            try r.end()
            result = try makeTakeover(assign: false, owner: owner, space: space)

        case 10: // AssignWithSeed
            _ = try r.pubkeyString() // base
            _ = try r.seed()
            let owner = try r.pubkeyString()
            _ = try accountKey(ix, at: 1) // base account
            try r.end()
            result = try makeTakeover(assign: true, owner: owner)

        case 11: // TransferWithSeed
            let amount = try r.u64()
            _ = try r.seed()
            _ = try r.pubkeyString() // seed owner
            _ = try accountKey(ix, at: 1) // base account
            try r.end()
            result = try makeTransfer(amount: amount, destinationIndex: 2)

        case 12: // UpgradeNonceAccount
            try r.end()
            result = makeNonceWarning(opName: "Upgrade Nonce")

        default:
            return nil
        }

        return result
    }

    // MARK: - SPL Token & Token-2022

    private static func checkedAsset(
        mint: Address,
        decimals: Int,
        context: DecodeContext
    ) throws -> AssetRef {
        guard (0...255).contains(decimals) else {
            throw DecodeError.invalidCursorData("Invalid token decimals \(decimals)")
        }
        if let known = context.assets[mint.value] {
            guard known.mint.value == mint.value && known.decimals == Int64(decimals) else {
                throw DecodeError.invalidCursorData("Mint metadata disagrees with instruction")
            }
            return known
        }
        return AssetRef(mint: try AssetMint(mint.value), symbol: nil, decimals: Int64(decimals))
    }

    private static func checkTokenAccount(
        _ address: Address,
        matches asset: AssetRef,
        context: DecodeContext
    ) throws {
        if let known = context.tokenAccounts[address.value] {
            guard known.mint == asset.mint && known.decimals == asset.decimals else {
                throw DecodeError.invalidCursorData("Token account metadata disagrees with instruction")
            }
        }
    }

    static func decodeToken(_ ix: Ix, context: DecodeContext) throws -> DecodeResult? {
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        var r = DecodeCursor(bytes)
        let tag = try r.u8()

        let result: DecodeResult
        switch tag {
        case 3, 12: // Transfer / TransferChecked
            let checked = (tag == 12)
            let amount = try r.u64()
            let asset: AssetRef
            if checked {
                let decimals = Int(try r.u8())
                asset = try checkedAsset(mint: try accountKey(ix, at: 1), decimals: decimals, context: context)
            } else {
                let source = try accountKey(ix, at: 0)
                guard let known = context.tokenAccounts[source.value] else {
                    return nil
                }
                asset = known
            }
            guard asset.mint.value != "SOL", (0...255).contains(asset.decimals) else {
                return nil
            }
            try DecodeBytes.decodePublicKey(asset.mint.value)
            let from = try accountKey(ix, at: 0)
            let destinationIndex = checked ? 2 : 1
            let to = try accountKey(ix, at: destinationIndex)
            _ = try accountKey(ix, at: checked ? 3 : 2) // authority (may have extra multisig signers)
            try checkTokenAccount(from, matches: asset, context: context)
            try checkTokenAccount(to, matches: asset, context: context)
            try r.end()
            let formatted = try DecodeBytes.formatRawAmount(amount, decimals: Int(asset.decimals))
            result = DecodeFlags.action(
                .transfer(
                    DecodedActionTransfer(
                        asset: asset,
                        from: from,
                        to: to,
                        amount: try Exact(formatted)
                    )
                )
            )

        case 4, 13: // Approve / ApproveChecked
            let checked = (tag == 13)
            let amount = try r.u64()
            if checked {
                let decimals = Int(try r.u8())
                _ = try checkedAsset(mint: try accountKey(ix, at: 1), decimals: decimals, context: context)
            }
            let account = try accountKey(ix, at: 0)
            let delegate = try accountKey(ix, at: checked ? 2 : 1)
            _ = try accountKey(ix, at: checked ? 3 : 2) // authority
            try r.end()
            result = DecodeFlags.action(
                .tokenAuthority(
                    DecodedActionTokenAuthority(
                        op: .approve,
                        account: account,
                        to: delegate
                    )
                ),
                flags: [
                    DecodeFlags.danger(
                        .TOKEN_DELEGATE_OR_CLOSE,
                        evidence: [
                            "account": account.value,
                            "delegate": delegate.value,
                            "amount": String(amount),
                        ]
                    ),
                ]
            )

        case 6: // SetAuthority
            let authorityType = try r.u8()
            // Base SPL Token authority types (0..3) only; Token-2022 extension authorities fail closed.
            guard authorityType <= 3 else {
                return nil
            }
            let newAuthority = try r.option { cursor in
                try cursor.pubkeyAddress()
            }
            let account = try accountKey(ix, at: 0)
            _ = try accountKey(ix, at: 1) // current authority
            try r.end()
            result = DecodeFlags.action(
                .tokenAuthority(
                    DecodedActionTokenAuthority(
                        op: .setAuthority,
                        account: account,
                        to: newAuthority
                    )
                ),
                flags: [
                    DecodeFlags.danger(
                        .AUTHORITY_CHANGE,
                        evidence: [
                            "account": account.value,
                            "authorityType": String(authorityType),
                            "to": newAuthority?.value ?? "none",
                        ]
                    ),
                ]
            )

        case 9: // CloseAccount
            let account = try accountKey(ix, at: 0)
            let destination = try accountKey(ix, at: 1)
            _ = try accountKey(ix, at: 2) // authority
            try r.end()
            result = DecodeFlags.action(
                .tokenAuthority(
                    DecodedActionTokenAuthority(
                        op: .closeAccount,
                        account: account,
                        to: destination
                    )
                ),
                flags: [
                    DecodeFlags.danger(
                        .TOKEN_DELEGATE_OR_CLOSE,
                        evidence: [
                            "account": account.value,
                            "destination": destination.value,
                        ]
                    ),
                ]
            )

        case 1, 16, 18: // InitializeAccount / InitializeAccount2 / InitializeAccount3
            let requiredLastIndex = (tag == 1) ? 3 : (tag == 16 ? 2 : 1)
            _ = try accountKey(ix, at: requiredLastIndex)
            let account = try accountKey(ix, at: 0)
            let mint = try accountKey(ix, at: 1)
            if tag != 1 {
                _ = try r.pubkeyString() // owner
            }
            try r.end()
            result = DecodeFlags.action(
                .tokenAccountCreate(
                    DecodedActionTokenAccountCreate(
                        detail: "Initialize token account \(account.value) for mint \(mint.value)"
                    )
                )
            )

        default:
            // Extensions and unrepresented token tags fail closed to unknown.
            return nil
        }

        return result
    }

    // MARK: - Associated Token Account Program

    static func decodeAssociatedToken(
        _ ix: Ix,
        context: DecodeContext,
        core: EmbeddedCore? = nil
    ) throws -> DecodeResult? {
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        if bytes.count > 1 || (bytes.count == 1 && bytes[0] != 0 && bytes[0] != 1) {
            return nil
        }
        _ = try accountKey(ix, at: 0) // payer
        let ata = try accountKey(ix, at: 1).value
        let owner = try accountKey(ix, at: 2).value
        let mint = try accountKey(ix, at: 3).value
        let system = try accountKey(ix, at: 4).value
        let tokenProgram = try accountKey(ix, at: 5).value
        guard system == DecodePrograms.system,
              tokenProgram == DecodePrograms.token || tokenProgram == DecodePrograms.token2022
        else {
            return nil
        }
        let expectedAta = try DecodePda.associatedTokenAddress(
            owner: owner,
            mint: mint,
            tokenProgram: tokenProgram,
            core: core
        )
        guard ata == expectedAta else {
            return nil
        }
        let asset = context.assets[mint]
        if let asset, asset.mint.value != mint {
            return nil
        }
        let label = asset?.symbol ?? mint
        return DecodeFlags.action(
            .tokenAccountCreate(
                DecodedActionTokenAccountCreate(
                    detail: "Associated token account for \(label) owned by \(owner)"
                )
            )
        )
    }

    // MARK: - Compute Budget Program

    static func decodeComputeBudget(_ ix: Ix, context _: DecodeContext) throws -> DecodeResult? {
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        var r = DecodeCursor(bytes)
        let detail: String
        switch try r.u8() {
        case 1:
            detail = "Heap frame \(try r.u32())"
        case 2:
            detail = "Compute unit limit \(try r.u32())"
        case 3:
            detail = "Compute unit price \(try r.u64())"
        case 4:
            detail = "Loaded accounts data size limit \(try r.u32())"
        default:
            return nil
        }
        try r.end()
        return DecodeFlags.action(.computeBudget(DecodedActionComputeBudget(detail: detail)))
    }

    // MARK: - Memo Programs

    static func decodeMemo(_ ix: Ix) throws -> DecodeResult? {
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        let memo = try DecodeBytes.decodeStrictUTF8(bytes, stripSingleLeadingBOM: true)
        return DecodeFlags.action(.memo(DecodedActionMemo(detail: memo)))
    }

    // MARK: - Authority-Warning Adapters (BPF Upgradeable Loader, Stake, Vote)

    static func decodeUpgradeableLoader(_ ix: Ix) throws -> DecodeResult? {
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        var r = DecodeCursor(bytes)
        let tag = try r.u32()

        var extraFlags: [RiskFlag] = []
        switch tag {
        case 0: // InitializeBuffer
            try r.end()
        case 1: // Write: offset u32 + bincode Vec<u8>
            _ = try r.u32()
            let len = try r.count(width: 8, minBytes: 1)
            _ = try r.take(len)
            try r.end()
        case 2: // DeployWithMaxDataLen
            _ = try r.u64()
            try r.end()
        case 3: // Upgrade
            try r.end()
        case 4, 7: // SetAuthority / SetAuthorityChecked
            try r.end()
            if let account = optionalAccountKey(ix, at: 0)?.value {
                let newAuthority = optionalAccountKey(ix, at: 2)?.value
                extraFlags.append(
                    DecodeFlags.danger(
                        .AUTHORITY_CHANGE,
                        evidence: [
                            "account": account,
                            "role": "program-upgrade-authority",
                            "to": newAuthority ?? "none",
                        ]
                    )
                )
            }
        case 5: // Close
            try r.end()
            if let program = optionalAccountKey(ix, at: 3)?.value {
                extraFlags.append(
                    DecodeFlags.danger(
                        .AUTHORITY_CHANGE,
                        evidence: [
                            "programId": ix.programId.value,
                            "detail": "Closes program \(program). It stops working, and no program can be deployed at this address again.",
                        ]
                    )
                )
            }
        case 6, 9: // ExtendProgram / ExtendProgramChecked
            _ = try r.u32()
            try r.end()
        case 8: // Migrate
            try r.end()
        default:
            return nil
        }

        return DecodeFlags.unknown(
            instruction: ix,
            rawBytes: bytes,
            reason: "unsupportedOrMalformedInstruction",
            extraFlags: extraFlags
        )
    }

    private static func readStakeAuthorizeRole(_ r: inout DecodeCursor) throws -> String {
        switch try r.u32() {
        case 0: return "stake-staker"
        case 1: return "stake-withdrawer"
        default: throw DecodeError.invalidCursorData("Unknown StakeAuthorize enum value")
        }
    }

    static func decodeStake(_ ix: Ix) throws -> DecodeResult? {
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        var r = DecodeCursor(bytes)
        let tag = try r.u32()

        var extraFlags: [RiskFlag] = []
        func appendAuthorityChange(role: String, newAuthority: String?) {
            if let account = optionalAccountKey(ix, at: 0)?.value, let newAuthority {
                extraFlags.append(
                    DecodeFlags.danger(
                        .AUTHORITY_CHANGE,
                        evidence: [
                            "account": account,
                            "role": role,
                            "to": newAuthority,
                        ]
                    )
                )
            }
        }

        switch tag {
        case 0: // Initialize
            _ = try r.pubkeyString()
            _ = try r.pubkeyString()
            _ = try r.i64()
            _ = try r.u64()
            _ = try r.pubkeyString()
            try r.end()
        case 1: // Authorize
            let newAuthority = try r.pubkeyString()
            let role = try readStakeAuthorizeRole(&r)
            try r.end()
            appendAuthorityChange(role: role, newAuthority: newAuthority)
        case 2, 5, 7, 9, 13, 14, 15:
            try r.end()
        case 3, 4, 16, 17: // Split, Withdraw, MoveStake, MoveLamports
            _ = try r.u64()
            try r.end()
        case 6: // SetLockup
            _ = try r.option { try $0.i64() }
            _ = try r.option { try $0.u64() }
            _ = try r.option { try $0.pubkeyString() }
            try r.end()
        case 8: // AuthorizeWithSeed
            let newAuthority = try r.pubkeyString()
            let role = try readStakeAuthorizeRole(&r)
            _ = try r.seed()
            _ = try r.pubkeyString()
            try r.end()
            appendAuthorityChange(role: role, newAuthority: newAuthority)
        case 10: // AuthorizeChecked
            let role = try readStakeAuthorizeRole(&r)
            try r.end()
            appendAuthorityChange(role: role, newAuthority: optionalAccountKey(ix, at: 3)?.value)
        case 11: // AuthorizeCheckedWithSeed
            let role = try readStakeAuthorizeRole(&r)
            _ = try r.seed()
            _ = try r.pubkeyString()
            try r.end()
            appendAuthorityChange(role: role, newAuthority: optionalAccountKey(ix, at: 3)?.value)
        case 12: // SetLockupChecked
            _ = try r.option { try $0.i64() }
            _ = try r.option { try $0.u64() }
            try r.end()
        default:
            return nil
        }

        return DecodeFlags.unknown(
            instruction: ix,
            rawBytes: bytes,
            reason: "unsupportedOrMalformedInstruction",
            extraFlags: extraFlags
        )
    }

    private static let blsKeyAndProofSize = 48 + 96

    private static func readVoteAuthorizeIsWithdrawer(_ r: inout DecodeCursor) throws -> Bool {
        switch try r.u32() {
        case 0:
            return false
        case 1:
            return true
        case 2:
            _ = try r.take(blsKeyAndProofSize)
            return false
        default:
            throw DecodeError.invalidCursorData("Unknown VoteAuthorize enum value")
        }
    }

    private static func readCommissionKind(_ r: inout DecodeCursor) throws {
        let kind = try r.u32()
        guard kind == 0 || kind == 1 else {
            throw DecodeError.invalidCursorData("Unknown CommissionKind enum value")
        }
    }

    static func decodeVote(_ ix: Ix) throws -> DecodeResult? {
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        var r = DecodeCursor(bytes)
        let tag = try r.u32()

        var extraFlags: [RiskFlag] = []
        func appendWithdrawerChange(isWithdrawer: Bool, newAuthority: String?) {
            if isWithdrawer, let account = optionalAccountKey(ix, at: 0)?.value, let newAuthority {
                extraFlags.append(
                    DecodeFlags.danger(
                        .AUTHORITY_CHANGE,
                        evidence: [
                            "account": account,
                            "role": "vote-withdrawer",
                            "to": newAuthority,
                        ]
                    )
                )
            }
        }

        switch tag {
        case 0: // InitializeAccount
            _ = try r.pubkeyString()
            _ = try r.pubkeyString()
            _ = try r.pubkeyString()
            _ = try r.u8()
            try r.end()
        case 1: // Authorize
            let newAuthority = try r.pubkeyString()
            let isWithdrawer = try readVoteAuthorizeIsWithdrawer(&r)
            try r.end()
            appendWithdrawerChange(isWithdrawer: isWithdrawer, newAuthority: newAuthority)
        case 2, 6, 8, 9, 12, 13, 14, 15:
            // Consensus vote state payloads have variable layouts and no authority change.
            break
        case 3, 19: // Withdraw, DepositDelegatorRewards
            _ = try r.u64()
            try r.end()
        case 4: // UpdateValidatorIdentity
            try r.end()
        case 5: // UpdateCommission
            _ = try r.u8()
            try r.end()
        case 7: // AuthorizeChecked
            let isWithdrawer = try readVoteAuthorizeIsWithdrawer(&r)
            try r.end()
            appendWithdrawerChange(isWithdrawer: isWithdrawer, newAuthority: optionalAccountKey(ix, at: 3)?.value)
        case 10: // AuthorizeWithSeed
            let isWithdrawer = try readVoteAuthorizeIsWithdrawer(&r)
            _ = try r.pubkeyString()
            _ = try r.seed()
            let newAuthority = try r.pubkeyString()
            try r.end()
            appendWithdrawerChange(isWithdrawer: isWithdrawer, newAuthority: newAuthority)
        case 11: // AuthorizeCheckedWithSeed
            let isWithdrawer = try readVoteAuthorizeIsWithdrawer(&r)
            _ = try r.pubkeyString()
            _ = try r.seed()
            try r.end()
            appendWithdrawerChange(isWithdrawer: isWithdrawer, newAuthority: optionalAccountKey(ix, at: 3)?.value)
        case 16: // InitializeAccountV2
            _ = try r.pubkeyString()
            _ = try r.pubkeyString()
            _ = try r.take(blsKeyAndProofSize)
            _ = try r.pubkeyString()
            _ = try r.u16()
            _ = try r.u16()
            try r.end()
        case 17: // UpdateCommissionCollector
            try readCommissionKind(&r)
            try r.end()
            if let voteAccount = optionalAccountKey(ix, at: 0)?.value,
               let collector = optionalAccountKey(ix, at: 1)?.value,
               collector != voteAccount
            {
                extraFlags.append(
                    DecodeFlags.danger(
                        .AUTHORITY_CHANGE,
                        evidence: [
                            "account": voteAccount,
                            "role": "vote-commission-collector",
                            "to": collector,
                        ]
                    )
                )
            }
        case 18: // UpdateCommissionBps
            _ = try r.u16()
            try readCommissionKind(&r)
            try r.end()
        default:
            return nil
        }

        return DecodeFlags.unknown(
            instruction: ix,
            rawBytes: bytes,
            reason: "unsupportedOrMalformedInstruction",
            extraFlags: extraFlags
        )
    }
}
