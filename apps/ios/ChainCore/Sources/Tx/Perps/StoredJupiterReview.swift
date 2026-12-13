import Foundation

public enum StoredJupiterAction: Sendable, Equatable { case approve, execute }

/// An existing proposal never supplies a hedge ratio. Verify and show the
/// actual USD size, collateral and bound encoded in the vault message.
public struct StoredJupiterReview: Sendable, Equatable {
    public let action: StoredJupiterAction
    public let member: String
    public let transaction: UnsignedTransaction
    public let blockhash: VerifiedBlockhash
    public let feeLamports: UInt64
    public let slot: UInt64
    public let rent: JupiterRent
    public let economics: JupiterEconomics
    public let actions: [DecodedAction]
    public var desk: JupiterDesk { ledger.desk }
    public var limitPrice: String { JupiterUnits(order.limit).text() }
    public var maximumPrice: Bool { !order.entering && order.market.side == .short }
    public var requestAddress: String { order.request.address }
    public var escrow: String { order.escrow }
    public var index: String { String(order.index) }
    let order: JupiterRequest
    let ledger: JupiterLedger

    public func isCurrent(now: Int64) -> Bool {
        now >= desk.observedAt && now - desk.observedAt <= 60_000
    }
}

extension JupiterRequest {
    static func stored(_ state: VerifiedProposalState) throws -> (JupiterTarget, Self) {
        let tx = state.vaultTransaction
        guard tx.ephemeralSignerBumps.isEmpty, tx.message.addressTableLookups.isEmpty,
              state.lookupTables.isEmpty, state.resolvedInstructions.count == 1,
              let ix = state.resolvedInstructions.first, ix.programId == JupiterPerpsDecoder.programId,
              ix.accounts.count == 16, let index = UInt64(state.transactionIndex),
              ix.dataHex.utf8.count <= 86 else { throw JupiterPositionError.batch }
        let bytes = try ByteCodec.hexDecode(ix.dataHex)
        let opening = bytes.prefix(8).elementsEqual([184,85,199,24,105,171,156,56])
        guard bytes.count >= 40, let symbol = JupiterPerpsDecoder.custodies.first(where: {
            $0.value == ix.accounts[7].pubkey
        })?.key else { throw JupiterPositionError.unsupported }
        let side: Side = ix.accounts[7].pubkey == ix.accounts[8].pubkey ? .long : .short
        if opening {
            guard symbol == "SOL", side == .short else { throw JupiterPositionError.direction }
        } else {
            guard bytes.prefix(8).elementsEqual([74,198,195,86,193,99,1,79]), bytes.count == 43,
                  bytes[8..<24].allSatisfy({ $0 == 0 }), bytes[33..<35].elementsEqual([1, 1])
            else { throw JupiterPositionError.partial }
        }
        let market = try JupiterMarket(symbol: symbol, side: side)
        let target = try JupiterTarget(
            multisig: state.multisigAddress, vaultIndex: tx.vaultIndex, market: market, opening: opening
        )
        func value(_ offset: Int) -> JupiterUnits {
            JupiterUnits(bytes[offset..<(offset + 8)].reversed().reduce(UInt64(0)) { ($0 << 8) | UInt64($1) })
        }
        let order = try Self(market: market, vault: target.vault, index: index, entering: opening,
                             size: opening ? value(8) : 1, margin: opening ? value(16) : 0, limit: value(opening ? 25 : 24))
        // The bridge supplies both encodings on a decompiled instruction.
        // The local builder only needs the hex representation.
        guard ix.programId == order.instruction.programId, ix.accounts == order.instruction.accounts,
              ix.dataHex == order.instruction.dataHex, ix.dataB64 == bytes.base64EncodedString()
        else { throw JupiterPositionError.changed }
        return (target, order)
    }

    func assess(_ desk: JupiterDesk) throws -> JupiterEconomics {
        let terms = desk.terms
        let bound = try terms.limit(opening: entering, bps: entering ? 50 : 100)
        let price = JupiterUnits(limit)
        let mark = terms.mark.price
        if !entering && market.side == .short {
            guard mark <= price, price <= bound else { throw JupiterPositionError.band }
        } else {
            guard price <= mark, price >= bound else { throw JupiterPositionError.band }
        }
        if !entering {
            guard let held = desk.position else { throw JupiterPositionError.account }
            return try terms.projection(held)
        }
        guard margin <= desk.rawTokens else { throw JupiterPositionError.collateral }
        let quantity = JupiterUnits(size), collateral = JupiterUnits(margin)
        let spot = try (JupiterUnits(desk.vaultLamports) * terms.mark.numerator)
            .divided(by: terms.mark.denominator * 1_000_000_000, .halfEven)
        guard quantity <= spot, try (1...6).contains(where: { steps in
            let units = try (quantity * 2).divided(by: JupiterUnits(UInt64(steps)) * 500_000, .ceil)
            return units * 500_000 == collateral
        }) else { throw JupiterPositionError.size }
        return try terms.opening(size: quantity, margin: collateral)
    }
}

extension JupiterProposalComposer {
    public func prepareStored(
        _ state: VerifiedProposalState, member: String, action: StoredJupiterAction, hash: VerifiedBlockhash
    ) async throws -> StoredJupiterReview {
        try await stored(state, member: member, action: action, hash: hash, previous: nil)
    }

    public func revalidateStored(_ review: StoredJupiterReview, state: VerifiedProposalState) async throws {
        guard review.isCurrent(now: clock()) else { throw JupiterPositionError.stale }
        _ = try await stored(state, member: review.member, action: review.action, hash: review.blockhash, previous: review)
        guard review.isCurrent(now: clock()) else { throw JupiterPositionError.stale }
        try Task.checkCancellation()
    }

    private func stored(
        _ state: VerifiedProposalState, member: String, action: StoredJupiterAction, hash: VerifiedBlockhash,
        previous: StoredJupiterReview?
    ) async throws -> StoredJupiterReview {
        let (target, order) = try JupiterRequest.stored(state)
        let tx = state.vaultTransaction
        let index = state.transactionIndex
        guard state.accountRead.match, state.accountRead.endpoints == hash.endpoints,
              let second = rpc.verificationEndpoint, [rpc.endpoint, second] == hash.endpoints,
              let stale = UInt64(state.multisig.staleTransactionIndex), order.index > stale,
              let membership = state.multisig.members.first(where: { $0.key == member })
        else { throw JupiterPositionError.changed }
        switch action {
        case .approve:
            guard membership.permissions.canVote, case .active = state.proposal.status,
                  !state.proposal.approved.contains(member) else { throw VaultProposalError.member }
        case .execute:
            guard membership.permissions.canExecute, case .approved = state.proposal.status
            else { throw VaultProposalError.member }
        }
        // Recompile all account privileges, duplicate indices and signer flags.
        // The member, not an untrusted creator, pays for the projection envelope.
        let request = VaultProposalRequest(
            multisig: target.multisig, creator: member, vaultIndex: tx.vaultIndex, instructions: [order.instruction]
        )
        let canonical = try VaultProposalBuilder.build(request, transactionIndex: index, blockhash: hash.blockhash)
        try order.check(canonical)
        guard tx.message == canonical.message, state.transactionPda == canonical.transactionAddress,
              state.proposalPda == canonical.proposalAddress else { throw JupiterPositionError.changed }
        try await rpc.verifyMainnet()
        let minimum = max(
            hash.primarySlot, hash.secondarySlot, previous?.slot ?? 0, state.accountRead.accounts.map(\.slot).max() ?? 0
        )
        let validation = JupiterValidation(member: member, order: order, stored: state)
        let ledger = try await JupiterLedger.load(
            rpc: rpc, target: target, minimum: minimum, validation: validation, clock: clock
        )
        let economics = try order.assess(ledger.desk)
        let rent = try await JupiterRent.read(
            rpc: rpc, position: ledger.desk.position == nil, destination: ledger.desk.tokenBytes == nil
        )
        guard let wallet = ledger.rows[member], ledger.desk.vaultLamports >= rent.total,
              ledger.desk.vaultLamports - rent.total >= rent.reserve else { throw VaultProposalError.rent }
        if let previous {
            try ledger.compare(previous.ledger, rpc: rpc)
            guard previous.rent == rent, previous.order == order, previous.economics.fee >= economics.fee
            else { throw JupiterPositionError.changed }
        }

        let transaction: UnsignedTransaction
        switch action {
        case .approve:
            transaction = try ApproverFlow.buildVote(state: state, member: member, vote: .approve, blockhash: hash.blockhash)
        case .execute:
            transaction = try await ApproverFlow.buildAndSimulateExecute(
                rpc: rpc, state: state, member: member, blockhash: hash.blockhash,
                computeBudget: .init(computeUnitLimit: 300_000)
            ).transaction
        }
        guard transaction.requiredSigners == [member] else { throw JupiterPositionError.changed }
        async let fee = rpc.verifiedFee(for: transaction, minContextSlot: ledger.slot)
        async let result = rpc.simulatePair(
            transaction: transaction, accounts: [member, state.proposalPda], minContextSlot: ledger.slot
        )
        async let projection = order.simulate(
            transaction: action == .approve ? canonical.simulation : transaction,
            rpc: rpc, before: ledger.rows, rent: rent, slot: ledger.slot, now: clock
        )
        let (network, pair, (_, slot)) = try await (fee, result, projection)
        let balance = try VaultTransferPlanner.lamports(wallet)
        guard network > 0, balance >= network, balance - network >= rent.reserve else { throw VaultProposalError.fee }
        if let previous {
            guard network == previous.feeLamports, transaction == previous.transaction
            else { throw JupiterPositionError.changed }
        }
        for response in [pair.0, pair.1] {
            guard max(response.slot, slot) - min(response.slot, slot) <= BlockhashExpiry.nonAtomicSlotJitter,
                  let rows = response.accounts, rows.count == 2,
                  let payer = rows[0], let receipt = rows[1], VaultTransferPlanner.system(payer),
                  try VaultTransferPlanner.lamports(payer) == balance - network else { throw JupiterPositionError.simulation }
            let record = try SquadsAccounts.decodeVerifiedProposal(receipt, multisig: target.multisig, index: index)
            try Self.checkRecord(record, state: state, action: action, member: member)
        }
        try await vaultComposer.verifyExpiry(hash)
        guard try await rpc.bothAcceptBlockhash(hash.blockhash, slot: slot) else { throw VaultProposalError.expired }
        guard ledger.desk.hasFreshMarks(now: clock()) else { throw JupiterPositionError.stale }
        try Task.checkCancellation()
        return StoredJupiterReview(
            action: action, member: member, transaction: transaction, blockhash: hash, feeLamports: network,
            slot: max(slot, pair.0.slot, pair.1.slot), rent: rent, economics: economics,
            actions: canonical.decoded.actions, order: order, ledger: ledger
        )
    }

    private static func checkRecord(
        _ record: ProposalAccount, state: VerifiedProposalState, action: StoredJupiterAction, member: String
    ) throws {
        let before = state.proposal
        guard record.cancelled == before.cancelled else { throw JupiterPositionError.simulation }
        if action == .execute {
            guard case .executed = record.status, record.approved == before.approved, record.rejected == before.rejected
            else { throw JupiterPositionError.simulation }
            return
        }
        let expected = before.rejected.filter { $0 != member }
        guard Set(record.approved) == Set(before.approved + [member]), record.approved.count == before.approved.count + 1,
              Set(record.rejected) == Set(expected), record.rejected.count == expected.count
        else { throw JupiterPositionError.simulation }
        if record.approved.count >= Int(state.multisig.threshold) {
            guard case .approved = record.status else { throw JupiterPositionError.simulation }
        } else {
            guard case .active = record.status else { throw JupiterPositionError.simulation }
        }
    }
}
