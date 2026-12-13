import Foundation

extension JupiterBuildClient {
    /// HTTP data supplies a candidate price and route only. Never accept serialized
    /// transactions, signatures, provider lookup contents or a provider blockhash.
    static func parse(
        _ data: Data, input: SwapInput, started: Date, initiated: ContinuousClock.Instant
    ) throws -> SwapQuote {
        guard data.count <= maxBytes, let root = try? StrictJSON.parse(data), let fields = root.objectValue else {
            throw SwapError.provider
        }
        func absent(_ key: String) -> Bool { fields[key] == nil || fields[key] == .null }
        guard root["transactionVersion"] == .int(0), root["swapMode"] == .string("ExactIn"),
              root["inputMint"] == .string(input.sell.tokenMint), root["outputMint"] == .string(input.buy.tokenMint),
              root["inAmount"] == .string(String(input.amount)), root["slippageBps"] == .int(Int(input.slippageBps)),
              let impact = root["priceImpactPct"]?.stringValue, impact.utf8.count <= 80, Exact.isValid(impact),
              absent("platformFee"), absent("simulationError"), absent("dynamicSlippageReport"),
              absent("transaction"), absent("swapTransaction"), absent("signatures")
        else { throw SwapError.quote }
        let output = try quantity(root["outAmount"])
        let threshold = try quantity(root["otherAmountThreshold"])
        let floor = try JupiterSwap.floor(output, bps: input.slippageBps)
        guard threshold >= floor, threshold - floor <= 1 else { throw SwapError.quote }

        let slot = try fields["contextSlot"].map { try unsigned($0) }
        var sourceTime = started
        if let fetched = root["blockhashWithMetadata"]?["fetchedAt"] {
            let seconds = try unsigned(fetched["secs_since_epoch"])
            let nanos = try unsigned(fetched["nanos_since_epoch"])
            guard seconds <= 9_007_199_254_740_991, nanos < 1_000_000_000 else { throw SwapError.expired }
            let date = Date(timeIntervalSince1970: TimeInterval(seconds) + TimeInterval(nanos) / 1_000_000_000)
            guard date.timeIntervalSince(Date()) <= 5 else { throw SwapError.expired }
            sourceTime = min(date, started)
        }

        guard let plan = root["routePlan"]?.arrayValue, (1...2).contains(plan.count) else { throw SwapError.route }
        var asset = input.sell
        var amount = input.amount
        var venues: [SwapVenue] = []
        for item in plan {
            guard item["bps"] == .int(10_000), item["percent"] == .int(100),
                  let leg = item["swapInfo"], let label = leg["label"]?.stringValue,
                  let pool = leg["ammKey"]?.stringValue, leg["inputMint"] == .string(asset.tokenMint),
                  leg["inAmount"] == .string(String(amount)),
                  leg["feeAmount"] == nil || leg["feeAmount"] == .string("0") || leg["feeAmount"] == .null
            else { throw SwapError.route }
            let venue = try SwapVenue.verified(label: label, pool: pool)
            asset = try venue.output(for: asset)
            guard leg["outputMint"] == .string(asset.tokenMint) else { throw SwapError.quote }
            amount = try quantity(leg["outAmount"])
            venues.append(venue)
        }
        guard asset.tokenMint == input.buy.tokenMint, amount == output else { throw SwapError.quote }

        let allowed = Set(["computeBudgetInstructions", "setupInstructions", "swapInstruction", "cleanupInstruction"])
        for (key, value) in fields where key.lowercased().contains("instruction") && !allowed.contains(key) {
            guard value == .null || (key == "otherInstructions" && value == .array([])) else { throw SwapError.unsafe }
        }
        guard let budget = root["computeBudgetInstructions"]?.arrayValue, budget.count <= 3,
              let setup = root["setupInstructions"]?.arrayValue, setup.count <= 4,
              let candidate = root["swapInstruction"], candidate["programId"] == .string(JupiterSwap.program)
        else { throw SwapError.unsafe }
        // No provider-specified priority fee, limit or tip is retained.
        for value in budget {
            let item = try instruction(value)
            let bytes = try ByteCodec.hexDecode(item.dataHex)
            guard item.programId == DecodePrograms.computeBudget, item.accounts.isEmpty,
                  (bytes.first == 2 && bytes.count == 5) || (bytes.first == 3 && bytes.count == 9)
            else { throw SwapError.unsafe }
        }
        var parts = try (setup + [candidate]).map(instruction)
        if let cleanup = root["cleanupInstruction"], cleanup != .null { parts.append(try instruction(cleanup)) }
        let swap = try JupiterSwap.authenticate(parts, vault: input.vault, form: .wire)
        guard swap.sell == input.sell, swap.buy == input.buy, swap.amount == input.amount,
              swap.quoted == output, swap.minimum == floor, swap.slippageBps == input.slippageBps,
              swap.venues == venues else { throw SwapError.quote }

        var tables: [String] = []
        if let map = root["addressesByLookupTableAddress"], map != .null {
            guard let keys = map.objectValue?.keys, keys.count <= 4 else { throw SwapError.unsafe }
            tables = keys.sorted()
            for address in tables { try Base58.decodePublicKey(address) }
        }
        let quote = SwapQuote(
            input: input, swap: swap, lookupTables: tables, started: sourceTime, reportedImpact: impact,
            contextSlot: slot, initiated: initiated
        )
        try quote.check()
        return quote
    }

    private static func quantity(_ value: JSONValue?) throws -> UInt64 {
        guard let text = value?.stringValue, let amount = UInt64(text), amount > 0, String(amount) == text
        else { throw SwapError.quote }
        return amount
    }

    private static func unsigned(_ value: JSONValue?) throws -> UInt64 {
        guard let text = value?.numberLexeme, let number = UInt64(text), text == String(number)
        else { throw SwapError.quote }
        return number
    }

    private static func instruction(_ value: JSONValue) throws -> ResolvedInstruction {
        guard let program = value["programId"]?.stringValue, let keys = value["accounts"]?.arrayValue,
              keys.count <= 64, let data = value["data"]?.stringValue, data.utf8.count <= 64 else { throw SwapError.unsafe }
        let accounts = try keys.map { meta -> ResolvedAccountMeta in
            guard let address = meta["pubkey"]?.stringValue, let signer = meta["isSigner"]?.boolValue,
                  let writable = meta["isWritable"]?.boolValue else { throw SwapError.unsafe }
            return .init(pubkey: address, isSigner: signer, isWritable: writable)
        }
        let bytes = try ByteCodec.decodeCanonicalBase64(data)
        return ResolvedInstruction(programId: program, accounts: accounts, dataHex: ByteCodec.hexEncode(bytes))
    }
}
