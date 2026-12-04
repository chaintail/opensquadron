import Foundation

/// Pure local Squads v4 account decoders routed through the G-JS0 embedded JavaScriptCore core.
/// Callers on the signing path must supply account bytes that already passed `SolanaRpcClient.readVerified`.
public enum SquadsAccounts {
    public static func decode(
        owner: String,
        data: Data,
        expectedType: SquadsAccountKind? = nil,
        programId: String = SquadsPda.programId,
        strictLength: Bool = false,
        verifyRoundTrip: Bool = false,
        core: EmbeddedCore? = nil
    ) throws -> StoredAccount {
        guard owner == programId else {
            throw AccountDecodeError.invalidOwner(expected: programId, actual: owner)
        }
        let runtime = try core ?? EmbeddedCore.shared()
        var payload: [String: JSONValue] = [
            "owner": .string(owner),
            "dataHex": .string(ByteCodec.hexEncode(data)),
            "programId": .string(programId),
            "strictLength": .bool(strictLength),
            "verifyRoundTrip": .bool(verifyRoundTrip),
        ]
        if let expectedType {
            payload["expectedType"] = .string(expectedType.rawValue)
        }

        let responseJSON: String
        do {
            responseJSON = try runtime.invokeJSON(
                method: "decodeAccount",
                inputJSON: StrictJSON.stringify(.object(payload), sortedKeys: false)
            )
        } catch let error as ChainCoreError {
            throw mapDecodeError(error, expectedType: expectedType)
        }

        let parsed = try StrictJSON.parse(responseJSON)
        guard let kindStr = parsed["accountType"]?.stringValue,
              let kind = SquadsAccountKind(rawValue: kindStr),
              let value = parsed["value"]
        else {
            throw AccountDecodeError.malformedData("Unexpected decoder output")
        }
        if let expectedType, kind != expectedType {
            throw AccountDecodeError.unexpectedAccountType(expected: expectedType, actual: kind)
        }

        let valueData = StrictJSON.encodeData(value, sortedKeys: false)
        let decoder = JSONDecoder()
        do {
            switch kind {
            case .multisig:
                return .multisig(try decoder.decode(MultisigAccount.self, from: valueData))
            case .proposal:
                return .proposal(try decoder.decode(ProposalAccount.self, from: valueData))
            case .vaultTransaction:
                return .vaultTransaction(try decoder.decode(VaultTransactionAccount.self, from: valueData))
            case .configTransaction:
                return .configTransaction(try decoder.decode(ConfigTransactionAccount.self, from: valueData))
            case .spendingLimit:
                return .spendingLimit(try decoder.decode(SpendingLimitAccount.self, from: valueData))
            case .batch:
                return .batch(try decoder.decode(BatchAccount.self, from: valueData))
            case .vaultBatchTransaction:
                return .vaultBatchTransaction(try decoder.decode(VaultBatchTransactionAccount.self, from: valueData))
            case .transactionBuffer:
                return .transactionBuffer(try decoder.decode(TransactionBufferAccount.self, from: valueData))
            case .programConfig:
                return .programConfig(try decoder.decode(ProgramConfigAccount.self, from: valueData))
            }
        } catch {
            throw AccountDecodeError.malformedData("Failed to materialize \(kind.rawValue): \(error)")
        }
    }

    public static func decode(
        _ account: RpcAccountInfo,
        expectedType: SquadsAccountKind? = nil,
        programId: String = SquadsPda.programId,
        strictLength: Bool = false,
        verifyRoundTrip: Bool = false,
        core: EmbeddedCore? = nil
    ) throws -> StoredAccount {
        guard !account.executable else {
            throw AccountDecodeError.executableAccount(account.address)
        }
        let raw = try account.decodedData()
        return try decode(
            owner: account.owner,
            data: raw,
            expectedType: expectedType,
            programId: programId,
            strictLength: strictLength,
            verifyRoundTrip: verifyRoundTrip,
            core: core
        )
    }

    public static func decodeMultisig(
        _ account: RpcAccountInfo,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> MultisigAccount {
        guard case .multisig(let value) = try decode(account, expectedType: .multisig, programId: programId, core: core) else {
            throw AccountDecodeError.malformedData("Multisig decode failed")
        }
        return value
    }

    public static func decodeProposal(
        _ account: RpcAccountInfo,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> ProposalAccount {
        guard case .proposal(let value) = try decode(account, expectedType: .proposal, programId: programId, core: core) else {
            throw AccountDecodeError.malformedData("Proposal decode failed")
        }
        return value
    }

    public static func decodeVaultTransaction(
        _ account: RpcAccountInfo,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> VaultTransactionAccount {
        guard case .vaultTransaction(let value) = try decode(account, expectedType: .vaultTransaction, programId: programId, core: core) else {
            throw AccountDecodeError.malformedData("VaultTransaction decode failed")
        }
        return value
    }

    public static func decodeConfigTransaction(
        _ account: RpcAccountInfo,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> ConfigTransactionAccount {
        guard case .configTransaction(let value) = try decode(account, expectedType: .configTransaction, programId: programId, core: core) else {
            throw AccountDecodeError.malformedData("ConfigTransaction decode failed")
        }
        return value
    }

    /// Decodes a Multisig account and checks its PDA derivation and governance invariants.
    public static func decodeVerifiedMultisig(
        _ account: RpcAccountInfo,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> MultisigAccount {
        let multisig = try decodeMultisig(account, programId: programId, core: core)
        let derived = try SquadsPda.multisig(createKey: multisig.createKey, programId: programId, core: core)
        guard derived.address == account.address && derived.bump == multisig.bump else {
            throw AccountDecodeError.identityMismatch("Multisig PDA or bump does not match \(account.address)")
        }
        let voters = multisig.members.filter { $0.permissions.canVote }.count
        guard multisig.threshold >= 1 && Int(multisig.threshold) <= voters else {
            throw AccountDecodeError.invalidConfiguration("Threshold \(multisig.threshold) out of range for \(voters) voters")
        }
        guard let txIdx = UInt64(multisig.transactionIndex),
              let staleIdx = UInt64(multisig.staleTransactionIndex),
              staleIdx <= txIdx
        else {
            throw AccountDecodeError.invalidConfiguration("staleTransactionIndex exceeds transactionIndex")
        }
        if multisig.members.contains(where: { $0.permissions.mask > 7 }) {
            throw AccountDecodeError.invalidConfiguration("Member permission mask exceeds 7")
        }
        let uniqueKeys = Set(multisig.members.map(\.key))
        guard uniqueKeys.count == multisig.members.count else {
            throw AccountDecodeError.invalidConfiguration("Duplicate multisig member keys")
        }
        return multisig
    }

    /// Decodes a Proposal account and checks its PDA, bump, multisig and index bindings.
    public static func decodeVerifiedProposal(
        _ account: RpcAccountInfo,
        multisig: String,
        index: String,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> ProposalAccount {
        let proposal = try decodeProposal(account, programId: programId, core: core)
        let derived = try SquadsPda.proposal(multisig: multisig, index: index, programId: programId, core: core)
        guard derived.address == account.address,
              derived.bump == proposal.bump,
              proposal.multisig == multisig,
              proposal.transactionIndex == index
        else {
            throw AccountDecodeError.identityMismatch("Proposal PDA or identity mismatch for \(multisig)#\(index)")
        }
        return proposal
    }

    /// Decodes a VaultTransaction account and checks its transaction, vault and ephemeral-signer PDAs.
    public static func decodeVerifiedVaultTransaction(
        _ account: RpcAccountInfo,
        multisig: String,
        index: String,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> VaultTransactionAccount {
        let vt = try decodeVaultTransaction(account, programId: programId, core: core)
        let derivedTx = try SquadsPda.transaction(multisig: multisig, index: index, programId: programId, core: core)
        guard derivedTx.address == account.address,
              derivedTx.bump == vt.bump,
              vt.multisig == multisig,
              vt.index == index
        else {
            throw AccountDecodeError.identityMismatch("VaultTransaction PDA or identity mismatch for \(multisig)#\(index)")
        }
        let derivedVault = try SquadsPda.vault(multisig: multisig, index: vt.vaultIndex, programId: programId, core: core)
        guard derivedVault.bump == vt.vaultBump else {
            throw AccountDecodeError.identityMismatch("Vault bump mismatch on VaultTransaction")
        }
        for (i, bump) in vt.ephemeralSignerBumps.enumerated() {
            guard i <= Int(UInt8.max) else {
                throw AccountDecodeError.invalidConfiguration("Too many ephemeral signers")
            }
            let derivedEph = try SquadsPda.ephemeralSigner(transaction: derivedTx.address, index: UInt8(i), programId: programId, core: core)
            guard derivedEph.bump == bump else {
                throw AccountDecodeError.identityMismatch("Ephemeral signer bump mismatch at index \(i)")
            }
        }
        return vt
    }

    private static func mapDecodeError(_ error: ChainCoreError, expectedType: SquadsAccountKind?) -> AccountDecodeError {
        if case .javascriptException(let message) = error {
            if message.contains("Unknown Squads account discriminator") {
                return .unknownDiscriminator
            }
            if let expectedType, message.hasPrefix("Expected \(expectedType.rawValue) account, received ") {
                let actualName = String(message.dropFirst("Expected \(expectedType.rawValue) account, received ".count))
                if let actualKind = SquadsAccountKind(rawValue: actualName) {
                    return .unexpectedAccountType(expected: expectedType, actual: actualKind)
                }
            }
            return .malformedData(message)
        }
        return .malformedData(error.localizedDescription)
    }
}
