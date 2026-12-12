import Foundation

/// Rebuild SOL wrapping, ATA setup and every v1 or v2 exact-in byte. No instruction from
/// the provider is retained. A mismatch in the rebuilt transaction refuses the route.
struct JupiterRouteBuilder {
    typealias Meta = ResolvedAccountMeta
    typealias Instruction = ResolvedInstruction
    let vault: String
    let direct = Data([229,23,203,151,122,227,173,42])
    let shared = Data([193,32,155,51,65,214,156,129])
    let directV2 = Data([0xbb,0x64,0xfa,0xcc,0x31,0xc4,0xaf,0x14])
    let sharedV2 = Data([0xd1,0x98,0x53,0x93,0x7c,0xfe,0xd8,0xe9])
    let token = DecodePrograms.token
    let jupiter = JupiterSwap.program
    let eventAuthority = "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf"

    func key(_ pubkey: String, writable: Bool = false, signer: Bool = false) -> Meta {
        Meta(pubkey: pubkey, isSigner: signer, isWritable: writable)
    }
    func write(_ pubkey: String) -> Meta { key(pubkey, writable: true) }
    func ix(_ program: String, _ keys: [Meta], _ data: Data) -> Instruction {
        Instruction(programId: program, accounts: keys, dataHex: ByteCodec.hexEncode(data))
    }
    func bytes(_ raw: UInt64) -> Data {
        Data((0..<8).map { UInt8(truncatingIfNeeded: raw >> ($0 * 8)) })
    }
    func ata(_ mint: String, _ destination: String) -> Instruction {
        ix(DecodePrograms.associatedToken, [
            key(vault, writable: true, signer: true), write(destination), key(vault),
            key(mint), key(DecodePrograms.system), key(token)
        ], Data([1]))
    }

    struct Plan {
        let v2: Bool
        let venues: [SwapVenue]
        let authority: String?
        let amount: UInt64
        let quoted: UInt64
        let bps: UInt16
        let data: Data
    }

    func plan(_ data: Data, keys: [Meta]) throws -> Plan {
        let v2 = data.starts(with: directV2) || data.starts(with: sharedV2)
        let usesShared = data.starts(with: shared) || data.starts(with: sharedV2)
        guard usesShared || v2 || data.starts(with: direct), (35...45).contains(data.count) else { throw SwapError.route }
        let start = usesShared ? 9 : 8
        let routeStart = v2 ? start + 22 : start
        let count = Int(data[routeStart])
        let stride = v2 ? 5 : 4
        guard (1...2).contains(count), data.count == routeStart + 4 + count * stride + (v2 ? 0 : 19)
        else { throw SwapError.route }
        var payload = v2 ? (usesShared ? sharedV2 : directV2) : (usesShared ? shared : direct)
        var authority: String?
        if usesShared {
            authority = try SquadsPda.findProgramAddress(
                seeds: [Data("authority".utf8), Data([data[8]])], programId: jupiter
            ).address
            payload.append(data[8])
        }
        var route = Data([UInt8(count), 0, 0, 0])
        var venues: [SwapVenue] = []
        for step in 0..<count {
            let value = data[routeStart + 4 + step * stride]
            guard let venue = [SwapVenue.one, .byreal, .raydium].first(where: { $0.tag == value }),
                  !venues.contains(venue), venue != .one || (count == 1 && !usesShared)
            else { throw SwapError.route }
            if venue == .raydium && count == 1 && keys.contains(where: { $0.pubkey == SwapVenue.raydiumUSDC.pool }) {
                venues.append(.raydiumUSDC)
            } else { venues.append(venue) }
            route.append(venue.tag)
            route.append(contentsOf: v2 ? [0x10, 0x27] : [100])
            route.append(contentsOf: [UInt8(step), UInt8(step + 1)])
        }
        guard count == 1 || usesShared else { throw SwapError.route }
        let trailer = v2 ? start : data.count - 19
        func raw(_ offset: Int) -> UInt64 {
            data[(trailer + offset)..<(trailer + offset + 8)].reversed().reduce(0) { ($0 << 8) | UInt64($1) }
        }
        let amount = raw(0), quoted = raw(8)
        let bps = UInt16(data[trailer + 16]) | (UInt16(data[trailer + 17]) << 8)
        guard amount > 0, quoted > 0, (1...200).contains(bps) else { throw SwapError.route }
        if !v2 { payload.append(route) }
        payload.append(bytes(amount))
        payload.append(bytes(quoted))
        payload.append(contentsOf: [UInt8(bps), 0, 0])
        if v2 {
            payload.append(contentsOf: [0, 0, 0])
            payload.append(route)
        }
        guard data == payload else { throw SwapError.unsafe }
        return Plan(v2: v2, venues: venues, authority: authority, amount: amount, quoted: quoted, bps: bps, data: payload)
    }

    func authenticate(_ instructions: [Instruction], form: JupiterSwap.Form) throws -> JupiterSwap {
        try Base58.decodePublicKey(vault)
        guard (1...6).contains(instructions.count),
              let index = instructions.firstIndex(where: { $0.programId == jupiter }),
              instructions.count - index <= 2 else { throw SwapError.unsafe }
        for item in instructions {
            guard item.accounts.count <= 64, item.dataHex.utf8.count <= 90 else { throw SwapError.unsafe }
            for meta in item.accounts { try Base58.decodePublicKey(meta.pubkey) }
            if let b64 = item.dataB64, try ByteCodec.hexDecode(item.dataHex).base64EncodedString() != b64 {
                throw SwapError.unsafe
            }
        }
        let swap = instructions[index]
        let plan = try plan(ByteCodec.hexDecode(swap.dataHex), keys: swap.accounts)
        let keys = swap.accounts
        let shared = plan.authority != nil
        guard keys.count >= (shared ? 13 : 9) else { throw SwapError.route }
        let source = keys[(shared ? 3 : 2) - (plan.v2 ? 1 : 0)].pubkey
        let destination = keys[(shared ? 6 : 3) - (plan.v2 ? 1 : 0)].pubkey
        var accounts: [String: SwapAsset] = [:]
        for asset in [SwapAsset.wrapped, .usdc, .usdt] { accounts[try asset.account(vault)] = asset }
        guard let input = accounts[source], let output = accounts[destination], input != output else { throw SwapError.unsafe }

        let closes = instructions.count == index + 2
        let sell: SwapAsset = input == .wrapped && instructions[..<index].contains(where: {
            $0.programId == DecodePrograms.system
        }) ? .sol : input
        let buy: SwapAsset = output == .wrapped && closes ? .sol : output
        guard !closes || sell == .sol || buy == .sol else { throw SwapError.unsafe }
        var local: [Instruction] = []
        var setup = Set<String>()
        var wrapped = false
        while local.count < index {
            let step = instructions[local.count]
            if step.programId == DecodePrograms.associatedToken, step.accounts.count == 6 {
                let account = step.accounts[1].pubkey
                guard (account == destination || (sell == .sol && account == source)),
                      setup.insert(account).inserted, let asset = accounts[account]
                else { throw SwapError.unsafe }
                local.append(ata(asset.tokenMint, account))
            } else {
                guard sell == .sol, !wrapped, setup.contains(source), local.count + 2 <= index else { throw SwapError.unsafe }
                wrapped = true
                local.append(ix(DecodePrograms.system, [
                    key(vault, writable: true, signer: true), write(source)
                ], Data([2,0,0,0]) + bytes(plan.amount)))
                local.append(ix(token, [write(source)], Data([17])))
            }
        }
        guard wrapped == (sell == .sol), buy != .sol || setup.contains(destination) else { throw SwapError.unsafe }
        let bindings = try bind(plan, input: input, output: output, source: source, destination: destination, keys: keys)
        local.append(ix(jupiter, bindings.keys, plan.data))
        if closes {
            local.append(ix(token, [
                write(sell == .sol ? source : destination), write(vault), key(vault, signer: true)
            ], Data([9])))
        }
        try check(local: local, given: instructions, form: form)
        return try JupiterSwap(
            vault: vault, sell: sell, buy: buy, source: source, destination: destination,
            amount: plan.amount, quoted: plan.quoted, minimum: JupiterSwap.floor(plan.quoted, bps: plan.bps),
            slippageBps: plan.bps, venues: plan.venues, closesWrapped: closes,
            createsDestination: setup.contains(destination), instructions: local,
            programAccounts: bindings.programAccounts, tokenAccounts: bindings.tokenAccounts
        )
    }

    private func check(local: [Instruction], given: [Instruction], form: JupiterSwap.Form) throws {
        let writable = Set(local.flatMap(\.accounts).filter(\.isWritable).map(\.pubkey) + [vault])
        guard local.count == given.count else { throw SwapError.unsafe }
        for (expected, actual) in zip(local, given) {
            guard actual.programId == expected.programId, actual.dataHex.lowercased() == expected.dataHex,
                  actual.accounts.count == expected.accounts.count else { throw SwapError.unsafe }
            for (meta, raw) in zip(expected.accounts, actual.accounts) {
                let global = key(meta.pubkey, writable: writable.contains(meta.pubkey), signer: meta.pubkey == vault)
                guard raw == (form == .wire ? meta : global) else { throw SwapError.unsafe }
            }
        }
    }
}
