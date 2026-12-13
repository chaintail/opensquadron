import Foundation

/// One native short request or a full close. No override can supply the
/// position, collateral mint, request counter, instruction or account flags.
struct JupiterRequest: Sendable, Equatable {
    let market: JupiterMarket
    let vault: String
    let index: UInt64
    let entering: Bool
    let size, margin, limit: UInt64
    let position: String
    let request: DerivedAddress
    let tokenAccount: String
    let escrow: String
    let instruction: ResolvedInstruction

    static func little(_ value: UInt64) -> Data {
        var number = value.littleEndian
        return withUnsafeBytes(of: &number) { Data($0) }
    }

    init(market: JupiterMarket, vault: String, index: UInt64, entering: Bool,
         size: JupiterUnits, margin: JupiterUnits, limit: JupiterUnits) throws {
        guard index > 0, limit > 0, size > 0, !entering || (market.side == .short && market.symbol == "SOL" && margin > 0)
        else { throw JupiterPositionError.terms }
        self.market = market
        self.vault = vault
        self.index = index
        self.entering = entering
        self.size = try entering ? size.wire() : 0
        self.margin = try entering ? margin.wire() : 0
        self.limit = try limit.wire()
        position = try market.position(vault).address
        request = try JupiterMarket.pda([
            Data("position_request".utf8), Base58.decodePublicKey(position), Self.little(index), Data([entering ? 1 : 2])
        ])
        tokenAccount = try VaultTransferPlanner.associated(owner: vault, mint: market.mint, program: DecodePrograms.token)
        escrow = try VaultTransferPlanner.associated(owner: request.address, mint: market.mint, program: DecodePrograms.token)
        let program = JupiterPerpsDecoder.programId
        let keys = try [
            vault, tokenAccount, JupiterMarket.pda([Data("perpetuals".utf8)]).address,
            JupiterPerpsDecoder.pool, position, request.address, escrow, market.custody,
            market.collateral, market.mint, program, DecodePrograms.token, DecodePrograms.associatedToken,
            DecodePrograms.system, JupiterMarket.pda([Data("__event_authority".utf8)]).address, program
        ]
        var bytes = entering ? Data([184,85,199,24,105,171,156,56]) : Data([74,198,195,86,193,99,1,79])
        if entering {
            bytes.append(Self.little(self.size))
            bytes.append(Self.little(self.margin))
            bytes.append(market.tag)
        } else {
            // entirePosition, so the quantity comes from the position at fill.
            bytes.append(Data(repeating: 0, count: 16))
        }
        bytes.append(Self.little(self.limit))
        bytes.append(0)
        if !entering { bytes.append(contentsOf: [1, 1]) }
        bytes.append(Self.little(index))
        let accounts = keys.enumerated().map { i, key in
            ResolvedAccountMeta(pubkey: key, isSigner: i == 0,
                                isWritable: i == 0 || i == 1 || i == 5 || i == 6 || (entering && i == 4))
        }
        instruction = ResolvedInstruction(programId: program, accounts: accounts, dataHex: ByteCodec.hexEncode(bytes))
    }

    func check(_ built: BuiltVaultProposal) throws {
        guard built.vault == vault, built.transactionIndex == String(index),
              built.request.instructions == [instruction], built.request.memo == nil,
              built.message.addressTableLookups.isEmpty, built.decoded.actions.count == 1
        else { throw JupiterPositionError.changed }
        let price = JupiterUnits(limit).text()
        switch built.decoded.actions[0] {
        case .perpClose(let close):
            guard !entering, close.account.value == position, close.venue == .jupiter, close.market == market.symbol,
                  close.side == market.side, close.sizeBase == nil, close.sizeUsd == nil, close.collateral == nil,
                  close.limitPrice.value == price, close.settle == .keeper else { throw JupiterPositionError.changed }
        case .perpOpen(let open):
            guard entering, open.account.value == position, open.venue == .jupiter, open.market == market.symbol,
                  open.side == market.side, open.limitPrice.value == price, open.settle == .keeper,
                  open.sizeUsd?.value == JupiterUnits(size).text(), open.collateral?.asset.mint.value == market.mint,
                  open.collateral?.amount.value == JupiterUnits(margin).text() else { throw JupiterPositionError.changed }
        default: throw JupiterPositionError.changed
        }
    }
}
