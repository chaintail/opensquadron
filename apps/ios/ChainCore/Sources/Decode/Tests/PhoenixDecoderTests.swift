import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

final class PhoenixDecoderTests: XCTestCase {
    private let registry = createDecoderRegistry()
    private let wording = WordingRenderer()

    private func makeLoader() throws -> VectorLoader {
        try VectorLoader()
    }

    private func ixCases(loader: VectorLoader) throws -> [JSONValue] {
        let doc = try JSONValue.parse(try loader.data("decode-phoenix/ix.json"))
        return try XCTUnwrap(doc["cases"]?.arrayValue)
    }

    private func ixCaseNamed(_ name: String, loader: VectorLoader) throws -> JSONValue {
        try XCTUnwrap(try ixCases(loader: loader).first(where: { $0["name"]?.stringValue == name }))
    }

    private func sequenceCases(loader: VectorLoader) throws -> [JSONValue] {
        let doc = try JSONValue.parse(try loader.data("decode-phoenix/withdraw-approval.json"))
        return try XCTUnwrap(doc["cases"]?.arrayValue)
    }

    private func decodeIx(_ value: JSONValue) throws -> Ix {
        try ContractJson.decode(Ix.self, shape: "Ix", from: value.jsonData())
    }

    private func u64LE(_ value: UInt64) -> [UInt8] {
        (0..<8).map { UInt8((value >> UInt64($0 * 8)) & 0xff) }
    }

    private func assertUnknown(
        _ ix: Ix,
        target: DecoderRegistry? = nil,
        reason: String = "unsupportedOrMalformedInstruction",
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let result = try (target ?? registry).decode(ix)
        guard case .unknown(let raw) = result.actions.first, result.actions.count == 1 else {
            return XCTFail("Expected single unknown action, got \(result.actions)", file: file, line: line)
        }
        XCTAssertEqual(raw.programId, ix.programId, file: file, line: line)
        XCTAssertEqual(raw.accounts, ix.keys, file: file, line: line)
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        XCTAssertEqual(raw.dataHex, ByteCodec.hexEncode(Data(bytes)), file: file, line: line)
        XCTAssertEqual(result.flags.count, 1, file: file, line: line)
        XCTAssertEqual(result.flags[0].code, .UNKNOWN_PROGRAM, file: file, line: line)
        XCTAssertEqual(result.flags[0].severity, .danger, file: file, line: line)
        XCTAssertEqual(result.flags[0].evidence["programId"], ix.programId.value, file: file, line: line)
        XCTAssertEqual(result.flags[0].evidence["reason"], reason, file: file, line: line)
    }

    private func assertSingleUnknown(
        _ ix: Ix,
        reason: String = "unsupportedOrMalformedInstruction",
        file: StaticString = #filePath,
        line: UInt = #line
    ) throws {
        let result = try PhoenixDecoder.decodeInstruction(ix)
        guard case .unknown(let raw) = result.actions.first, result.actions.count == 1 else {
            return XCTFail("Expected single unknown action, got \(result.actions)", file: file, line: line)
        }
        XCTAssertEqual(raw.programId, ix.programId, file: file, line: line)
        XCTAssertEqual(raw.accounts, ix.keys, file: file, line: line)
        let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
        XCTAssertEqual(raw.dataHex, ByteCodec.hexEncode(Data(bytes)), file: file, line: line)
        XCTAssertEqual(result.flags.count, 1, file: file, line: line)
        XCTAssertEqual(result.flags[0].code, .UNKNOWN_PROGRAM, file: file, line: line)
        XCTAssertEqual(result.flags[0].evidence["reason"], reason, file: file, line: line)
    }

    func testManifestPinsDecodePhoenixCorpusHashesAndDerivedPdas() throws {
        let loader = try makeLoader()
        let manifest = try JSONValue.parse(try loader.data("decode-phoenix/manifest.json"))
        let ixDoc = try JSONValue.parse(try loader.data("decode-phoenix/ix.json"))
        let seqDoc = try JSONValue.parse(try loader.data("decode-phoenix/withdraw-approval.json"))

        XCTAssertEqual(manifest["format"]?.stringValue, "vectors-decode-v1")
        XCTAssertEqual(seqDoc["format"]?.stringValue, "vectors-decode-sequence-v1")
        XCTAssertEqual(manifest["programId"]?.stringValue, PhoenixDecoder.eternalProgramId)
        XCTAssertEqual(manifest["emberProgramId"]?.stringValue, PhoenixDecoder.emberProgramId)
        XCTAssertEqual(manifest["emberState"]?.stringValue, PhoenixDecoder.emberState)
        XCTAssertEqual(ixDoc["programId"]?.stringValue, PhoenixDecoder.eternalProgramId)
        XCTAssertEqual(ixDoc["emberProgramId"]?.stringValue, PhoenixDecoder.emberProgramId)
        XCTAssertEqual(ixDoc["emberState"]?.stringValue, PhoenixDecoder.emberState)

        let files = try XCTUnwrap(manifest["files"]?.objectValue)
        for (name, entry) in files {
            let data = try loader.data("decode-phoenix/\(name)")
            let expectedSha = try XCTUnwrap(entry["sha256"]?.stringValue)
            XCTAssertEqual(ByteCodec.sha256Hex(data), expectedSha, name)
        }

        let singleCases = try ixCases(loader: loader)
        let seqCases = try sequenceCases(loader: loader)
        XCTAssertEqual(singleCases.count, 40)
        XCTAssertEqual(seqCases.count, 6)

        let ctx = try XCTUnwrap(ixDoc["context"])
        XCTAssertEqual(ctx["canonicalMint"]?.stringValue, PhoenixDecoder.canonicalMint)
        let solOpen = try decodeIx(try XCTUnwrap(try ixCaseNamed("sol_short_open_x1b", loader: loader)["input"]))
        let vault = solOpen.keys[3].pubkey.value
        XCTAssertEqual(ctx["traderPda"]?.stringValue, try PhoenixDecoder.traderAddress(authority: vault))

        let solPin = try XCTUnwrap(PhoenixDecoder.marketPins["SOL"])
        let btcPin = try XCTUnwrap(PhoenixDecoder.marketPins["BTC"])
        let ethPin = try XCTUnwrap(PhoenixDecoder.marketPins["ETH"])
        XCTAssertEqual(solOpen.keys.last?.pubkey.value, try PhoenixDecoder.splineCollectionAddress(market: solPin.market))
        let btcOpen = try decodeIx(try XCTUnwrap(try ixCaseNamed("btc_long_open", loader: loader)["input"]))
        XCTAssertEqual(btcOpen.keys.last?.pubkey.value, try PhoenixDecoder.splineCollectionAddress(market: btcPin.market))
        let ethClose = try decodeIx(try XCTUnwrap(try ixCaseNamed("eth_long_close", loader: loader)["input"]))
        XCTAssertEqual(ethClose.keys.last?.pubkey.value, try PhoenixDecoder.splineCollectionAddress(market: ethPin.market))

        let multiArena = try decodeIx(try XCTUnwrap(try ixCaseNamed("deposit_funds_multi_arena", loader: loader)["input"]))
        XCTAssertEqual(multiArena.keys[8].pubkey.value, PhoenixDecoder.gtiHeader)
        XCTAssertEqual(multiArena.keys[9].pubkey.value, try PhoenixDecoder.arenaAddress(kind: .gti, arenaIndex: 1))
        XCTAssertEqual(multiArena.keys[10].pubkey.value, PhoenixDecoder.atbHeader)
        XCTAssertEqual(multiArena.keys[11].pubkey.value, try PhoenixDecoder.arenaAddress(kind: .atb, arenaIndex: 1))
    }

    func testAll40DecodePhoenixSingleVectorsMatchExactContractJson() throws {
        let loader = try makeLoader()
        for item in try ixCases(loader: loader) {
            let name = try XCTUnwrap(item["name"]?.stringValue)
            let ix = try decodeIx(try XCTUnwrap(item["input"]))
            let expectedAction = try XCTUnwrap(item["expected"])
            let expectedFlags = try XCTUnwrap(item["expectedFlags"])

            let actual = try PhoenixDecoder.decodeInstruction(ix)
            let encodedActions = try ContractJson.encodeToValue(actual.actions)
            let encodedFlags = try ContractJson.encodeToValue(actual.flags)
            XCTAssertEqual(encodedActions, .array([expectedAction]), "actions mismatch: \(name)")
            XCTAssertEqual(encodedFlags, expectedFlags, "flags mismatch: \(name)")
            try ContractJson.validate(shape: "DecodedAction[]", value: encodedActions)
            for flag in actual.flags {
                try ContractJson.validate(shape: "RiskFlag", value: try ContractJson.encodeToValue(flag))
            }

            let isPinnedSingleApprove = (name == "approve_ember_state_x1b" || name == "approve_ember_state_u64_max")
            let regResult = try registry.decode(ix)
            if !isPinnedSingleApprove {
                XCTAssertEqual(try ContractJson.encodeToValue(regResult.actions), .array([expectedAction]), "registry actions: \(name)")
                XCTAssertEqual(try ContractJson.encodeToValue(regResult.flags), expectedFlags, "registry flags: \(name)")
            } else {
                XCTAssertEqual(regResult.actions.first?.kind, "token.authority", "registry standalone approve: \(name)")
                XCTAssertEqual(regResult.flags.map(\.code), [.TOKEN_DELEGATE_OR_CLOSE], "registry standalone approve flag: \(name)")
            }

            if expectedAction["kind"]?.stringValue != "unknown" {
                let desc = try wording.describe(actual.actions[0])
                XCTAssertFalse(desc.title.isEmpty, "Missing title for \(name)")
                XCTAssertFalse(desc.lines.isEmpty, "Missing lines for \(name)")
            }
        }
    }

    func testAll6DecodePhoenixSequenceVectorsMatchExactContractJson() throws {
        let loader = try makeLoader()
        for item in try sequenceCases(loader: loader) {
            let name = try XCTUnwrap(item["name"]?.stringValue)
            let ixs = try XCTUnwrap(item["inputs"]?.arrayValue).map { try decodeIx($0) }
            let expectedActions = try XCTUnwrap(item["expectedActions"])
            let expectedFlags = try XCTUnwrap(item["expectedFlags"])

            let modes: [(String, DecodeResult)] = [
                ("standalone", try PhoenixDecoder.decodeInstructions(ixs)),
                ("decodeAllWithPhoenix", try registry.decodeAllWithPhoenix(ixs)),
                ("decodeAll", try registry.decodeAll(ixs)),
            ]
            for (mode, result) in modes {
                let encodedActions = try ContractJson.encodeToValue(result.actions)
                let encodedFlags = try ContractJson.encodeToValue(result.flags)
                XCTAssertEqual(encodedActions, expectedActions, "\(mode) actions mismatch: \(name)")
                XCTAssertEqual(encodedFlags, expectedFlags, "\(mode) flags mismatch: \(name)")
                try ContractJson.validate(shape: "DecodedAction[]", value: encodedActions)
                for flag in result.flags {
                    try ContractJson.validate(shape: "RiskFlag", value: try ContractJson.encodeToValue(flag))
                }
                for action in result.actions {
                    XCTAssertFalse(try wording.describe(action).title.isEmpty, "Missing title for \(name)/\(mode)")
                }
            }
        }
    }

    func testAll10Ven07SingleVectorsAnd8CompiledStoredMessages() throws {
        let loader = try makeLoader()
        let ven07 = try JSONValue.parse(try loader.data("decode-phoenix/ven07.json"))
        let singleCases = try XCTUnwrap(ven07["cases"]?.arrayValue)
        let storedMessages = try XCTUnwrap(ven07["storedMessages"]?.arrayValue)
        XCTAssertEqual(singleCases.count, 10)
        XCTAssertEqual(storedMessages.count, 8)

        for item in singleCases {
            let name = try XCTUnwrap(item["name"]?.stringValue)
            let ix = try decodeIx(try XCTUnwrap(item["input"]))
            let expectedAction = try XCTUnwrap(item["expected"])
            let expectedFlags = try XCTUnwrap(item["expectedFlags"])

            let actual = try PhoenixDecoder.decodeInstruction(ix)
            let encodedActions = try ContractJson.encodeToValue(actual.actions)
            let encodedFlags = try ContractJson.encodeToValue(actual.flags)
            XCTAssertEqual(encodedActions, .array([expectedAction]), "ven07 actions mismatch: \(name)")
            XCTAssertEqual(encodedFlags, expectedFlags, "ven07 flags mismatch: \(name)")
            try ContractJson.validate(shape: "DecodedAction[]", value: encodedActions)
            for flag in actual.flags {
                try ContractJson.validate(shape: "RiskFlag", value: try ContractJson.encodeToValue(flag))
            }

            let isPinnedSingleApprove =
                name == "ven07_withdraw_approve_ember" || name == "ven07_withdraw_approve_checked_ember"
            let regResult = try registry.decode(ix)
            if !isPinnedSingleApprove {
                XCTAssertEqual(try ContractJson.encodeToValue(regResult.actions), .array([expectedAction]), "ven07 registry actions: \(name)")
                XCTAssertEqual(try ContractJson.encodeToValue(regResult.flags), expectedFlags, "ven07 registry flags: \(name)")
            } else {
                XCTAssertEqual(regResult.actions.first?.kind, "token.authority", "ven07 registry standalone approve: \(name)")
                XCTAssertEqual(regResult.flags.map(\.code), [.TOKEN_DELEGATE_OR_CLOSE], "ven07 registry standalone approve flag: \(name)")
            }
        }

        for msg in storedMessages {
            let name = try XCTUnwrap(msg["name"]?.stringValue)
            let compactHex = try XCTUnwrap(msg["compactHex"]?.stringValue)
            let encoding: StoredMessageEncoding = (msg["encoding"]?.stringValue == "compact") ? .compact : .borsh
            let data = try ByteCodec.hexDecode(compactHex)
            let ixs = try StoredMessages.decompile(data, encoding: encoding)
            let expectedInputs = try XCTUnwrap(msg["inputs"]?.arrayValue).map { try decodeIx($0) }
            XCTAssertEqual(ixs, expectedInputs, "ven07 decompiled inputs mismatch: \(name)")

            let expectedActions = try XCTUnwrap(msg["expectedActions"])
            let expectedFlags = try XCTUnwrap(msg["expectedFlags"])
            let modes: [(String, DecodeResult)] = [
                ("standalone", try PhoenixDecoder.decodeInstructions(ixs)),
                ("decodeAllWithPhoenix", try registry.decodeAllWithPhoenix(ixs)),
                ("decodeAll", try registry.decodeAll(ixs)),
            ]
            for (mode, result) in modes {
                let encodedActions = try ContractJson.encodeToValue(result.actions)
                let encodedFlags = try ContractJson.encodeToValue(result.flags)
                XCTAssertEqual(encodedActions, expectedActions, "ven07 \(mode) actions mismatch: \(name)")
                XCTAssertEqual(encodedFlags, expectedFlags, "ven07 \(mode) flags mismatch: \(name)")
                try ContractJson.validate(shape: "DecodedAction[]", value: encodedActions)
                for flag in result.flags {
                    try ContractJson.validate(shape: "RiskFlag", value: try ContractJson.encodeToValue(flag))
                }
            }
        }
    }

    func testTruncatedExtendedTamperedAccountsAndOrderFieldsFailClosed() throws {
        let loader = try makeLoader()
        let semanticEternalOrEmber = try ixCases(loader: loader).filter { item in
            let ix = try decodeIx(try XCTUnwrap(item["input"]))
            let kind = item["expected"]?["kind"]?.stringValue
            return kind != "unknown"
                && (ix.programId.value == PhoenixDecoder.eternalProgramId || ix.programId.value == PhoenixDecoder.emberProgramId)
        }
        for item in semanticEternalOrEmber {
            let ix = try decodeIx(try XCTUnwrap(item["input"]))
            let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
            for size in 0..<bytes.count {
                let truncated = Ix(programId: ix.programId, keys: ix.keys, dataB64: Data(bytes[0..<size]).base64EncodedString())
                try assertUnknown(truncated)
                try assertSingleUnknown(truncated)
            }
            let extended = Ix(programId: ix.programId, keys: ix.keys, dataB64: Data(bytes + [0]).base64EncodedString())
            try assertUnknown(extended)
            try assertSingleUnknown(extended)
        }

        let solOpen = try decodeIx(try XCTUnwrap(try ixCaseNamed("sol_short_open_x1b", loader: loader)["input"]))
        let vault = solOpen.keys[3].pubkey
        let traderPda = solOpen.keys[4].pubkey
        let systemAddr = try Address(DecodePrograms.system)

        for name in [
            "ember_deposit_five_usdc",
            "ember_withdraw_x1b",
            "deposit_funds_five_usdc",
            "deposit_funds_multi_arena",
            "withdraw_funds_x1b",
            "sol_short_open_x1b",
            "sol_short_close_x1b",
            "sol_market_order_multi_arena",
        ] {
            let ix = try decodeIx(try XCTUnwrap(try ixCaseNamed(name, loader: loader)["input"]))
            let ownerIndex = (ix.programId.value == PhoenixDecoder.emberProgramId) ? 0 : 3
            let baseline = try registry.decode(ix)
            for idx in 0..<ix.keys.count {
                var flipSigner = ix.keys
                flipSigner[idx] = IxKey(pubkey: ix.keys[idx].pubkey, isSigner: !ix.keys[idx].isSigner, isWritable: ix.keys[idx].isWritable)
                try assertUnknown(Ix(programId: ix.programId, keys: flipSigner, dataB64: ix.dataB64))

                var flipWritable = ix.keys
                flipWritable[idx] = IxKey(pubkey: ix.keys[idx].pubkey, isSigner: ix.keys[idx].isSigner, isWritable: !ix.keys[idx].isWritable)
                if idx == ownerIndex {
                    // Compiled Squads messages promote the vault signer to writable (payerKey).
                    XCTAssertEqual(try registry.decode(Ix(programId: ix.programId, keys: flipWritable, dataB64: ix.dataB64)), baseline)
                } else {
                    try assertUnknown(Ix(programId: ix.programId, keys: flipWritable, dataB64: ix.dataB64))
                }

                if ix.keys[idx].pubkey != vault && ix.keys[idx].pubkey != traderPda {
                    var sub = ix.keys
                    sub[idx] = IxKey(pubkey: systemAddr, isSigner: ix.keys[idx].isSigner, isWritable: ix.keys[idx].isWritable)
                    try assertUnknown(Ix(programId: ix.programId, keys: sub, dataB64: ix.dataB64))
                }
            }
            let trailingKey = ix.keys + [IxKey(pubkey: systemAddr, isSigner: false, isWritable: false)]
            try assertUnknown(Ix(programId: ix.programId, keys: trailingKey, dataB64: ix.dataB64))
        }

        let orderBytes = try DecodeBytes.decodeCanonicalBase64(solOpen.dataB64)
        XCTAssertEqual(orderBytes.count, 65)
        for (offset, value): (Int, UInt8) in [
            (8, 0), (8, 1), (8, 3), (9, 2), (10, 2), (27, 2), (44, 3), (45, 2), (62, 2), (63, 1), (63, 129), (64, 2),
        ] {
            var mutated = orderBytes
            mutated[offset] = value
            try assertUnknown(Ix(programId: solOpen.programId, keys: solOpen.keys, dataB64: Data(mutated).base64EncodedString()))
        }
        // Zero price or zero numBaseLots fail closed.
        for offset in [11, 19] {
            var zeroed = orderBytes
            for j in 0..<8 { zeroed[offset + j] = 0 }
            try assertUnknown(Ix(programId: solOpen.programId, keys: solOpen.keys, dataB64: Data(zeroed).base64EncodedString()))
        }
        // Swapped spline fails closed.
        let btcSpline = try Address(try PhoenixDecoder.splineCollectionAddress(market: try XCTUnwrap(PhoenixDecoder.marketPins["BTC"]).market))
        var wrongSpline = solOpen.keys
        wrongSpline[wrongSpline.count - 1] = IxKey(pubkey: btcSpline, isSigner: false, isWritable: true)
        try assertUnknown(Ix(programId: solOpen.programId, keys: wrongSpline, dataB64: solOpen.dataB64))

        // Multi-arena tampering fails closed.
        let multiArena = try decodeIx(try XCTUnwrap(try ixCaseNamed("deposit_funds_multi_arena", loader: loader)["input"]))
        var dupArena = multiArena.keys
        dupArena[9] = dupArena[8]
        try assertUnknown(Ix(programId: multiArena.programId, keys: dupArena, dataB64: multiArena.dataB64))

        // Duplicate registration throws.
        XCTAssertThrowsError(try registry.registerPhoenix())

        // Invalid envelope throws.
        XCTAssertThrowsError(try PhoenixDecoder.decodeInstruction(Ix(programId: solOpen.programId, keys: solOpen.keys, dataB64: "Ag")))
        XCTAssertThrowsError(try PhoenixDecoder.arenaAddress(kind: .gti, arenaIndex: 0))
        XCTAssertThrowsError(try PhoenixDecoder.traderAddress(authority: vault.value, traderPdaIndex: 256))
    }

    func testApproveCheckedOptionalUsdcAtaWordingExplainErrorAndLookupTableWithdrawal() throws {
        let loader = try makeLoader()
        let approve = try decodeIx(try XCTUnwrap(try ixCaseNamed("approve_ember_state_x1b", loader: loader)["input"]))
        let wf = try decodeIx(try XCTUnwrap(try ixCaseNamed("withdraw_funds_x1b", loader: loader)["input"]))
        let ew = try decodeIx(try XCTUnwrap(try ixCaseNamed("ember_withdraw_x1b", loader: loader)["input"]))
        let solOpen = try decodeIx(try XCTUnwrap(try ixCaseNamed("sol_short_open_x1b", loader: loader)["input"]))
        let vault = solOpen.keys[3].pubkey
        let phxAta = try Address(try PhoenixDecoder.associatedTokenAddress(owner: vault.value, mint: PhoenixDecoder.canonicalMint))
        let usdcAta = try Address(try PhoenixDecoder.associatedTokenAddress(owner: vault.value, mint: PhoenixDecoder.usdcMint))
        let otherDelegate = try Address("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin")

        func makeChecked(
            tokenAccount: Address = phxAta,
            mint: String = PhoenixDecoder.canonicalMint,
            delegate: String = PhoenixDecoder.emberState,
            amount: UInt64 = 5_001_468,
            decimals: UInt8 = 6
        ) throws -> Ix {
            let data = [UInt8(13)] + u64LE(amount) + [decimals]
            return Ix(
                programId: try Address(DecodePrograms.token),
                keys: [
                    IxKey(pubkey: tokenAccount, isSigner: false, isWritable: true),
                    IxKey(pubkey: try Address(mint), isSigner: false, isWritable: false),
                    IxKey(pubkey: try Address(delegate), isSigner: false, isWritable: false),
                    IxKey(pubkey: vault, isSigner: true, isWritable: false),
                ],
                dataB64: Data(data).base64EncodedString()
            )
        }

        let validChecked = try makeChecked()
        let singleOk = try PhoenixDecoder.decodeInstruction(validChecked)
        XCTAssertTrue(singleOk.flags.isEmpty)
        XCTAssertEqual(singleOk.actions.first?.kind, "perp.collateral")

        let collapsedChecked = try registry.decodeAll([validChecked, wf, ew])
        XCTAssertTrue(collapsedChecked.flags.isEmpty)
        XCTAssertEqual(collapsedChecked.actions.count, 1)
        XCTAssertEqual(collapsedChecked.actions[0].kind, "perp.collateral")

        // Standalone ApproveChecked raises TOKEN_DELEGATE_OR_CLOSE in sequence mode.
        let standaloneChecked = try registry.decodeAll([validChecked])
        XCTAssertEqual(standaloneChecked.actions.first?.kind, "token.authority")
        XCTAssertEqual(standaloneChecked.flags.map(\.code), [.TOKEN_DELEGATE_OR_CLOSE])

        // Context disagreement fails closed to unknown in registry mode.
        let badCtx = DecodeContext(
            assets: [
                PhoenixDecoder.canonicalMint: AssetRef(
                    mint: try AssetMint(PhoenixDecoder.canonicalMint),
                    symbol: "phUSD",
                    decimals: 9
                ),
            ]
        )
        let contradicted = try registry.decodeAll([validChecked, wf, ew], context: badCtx)
        XCTAssertEqual(contradicted.actions[0].kind, "unknown")
        XCTAssertEqual(contradicted.flags.map(\.code), [.UNKNOWN_PROGRAM])

        // Bad delegates / mint / decimals / ATA / zero amount raise TOKEN_DELEGATE_OR_CLOSE.
        for bad in [
            try makeChecked(delegate: otherDelegate.value),
            try makeChecked(mint: PhoenixDecoder.usdcMint),
            try makeChecked(decimals: 9),
            try makeChecked(tokenAccount: usdcAta),
            try makeChecked(amount: 0),
        ] {
            let res = try registry.decodeAll([bad, wf, ew])
            XCTAssertEqual(res.actions.count, 3)
            XCTAssertEqual(res.actions[0].kind, "token.authority")
            XCTAssertEqual(res.flags.map(\.code), [.TOKEN_DELEGATE_OR_CLOSE])
        }

        // Optional USDC ATA inside withdrawal triple collapses cleanly.
        let createUsdcAta = Ix(
            programId: try Address(DecodePrograms.associatedToken),
            keys: [
                IxKey(pubkey: vault, isSigner: true, isWritable: true),
                IxKey(pubkey: usdcAta, isSigner: false, isWritable: true),
                IxKey(pubkey: vault, isSigner: false, isWritable: false),
                IxKey(pubkey: try Address(PhoenixDecoder.usdcMint), isSigner: false, isWritable: false),
                IxKey(pubkey: try Address(DecodePrograms.system), isSigner: false, isWritable: false),
                IxKey(pubkey: try Address(DecodePrograms.token), isSigner: false, isWritable: false),
            ],
            dataB64: Data([1]).base64EncodedString()
        )
        let withUsdcAta = try registry.decodeAll([approve, createUsdcAta, wf, ew])
        XCTAssertTrue(withUsdcAta.flags.isEmpty)
        XCTAssertEqual(withUsdcAta.actions.map(\.kind), ["token.account.create", "perp.collateral"])

        // Wording and explainError match product contract.
        let openText = try wording.describe(try registry.decode(solOpen).actions[0])
        XCTAssertEqual(openText.title, "Open a short SOL position on Phoenix")
        XCTAssertEqual(
            openText.lines,
            [
                "Size 0.01 SOL",
                "Limit price 59.72 USD",
                "Fills in the same step.",
                "Account BQCEyREG3E5igaCf9uSqhBVDAg3q5gfpc26ZuNnwLNts",
            ]
        )
        XCTAssertEqual(PhoenixDecoder.explainError(12289), .staleOracle)
        XCTAssertEqual(PhoenixDecoder.explainError(24582), .priceBandPassed)
        XCTAssertEqual(PhoenixDecoder.explainError(6028), .insufficientFunds)
        XCTAssertEqual(PhoenixDecoder.explainError(24580), .venueRefusesFill)
        XCTAssertEqual(PhoenixDecoder.explainError(6000), .programError)
        XCTAssertNil(PhoenixDecoder.explainError(-1))
        XCTAssertNil(PhoenixDecoder.explainError(999999))

        // End-to-end StoredMessage with lookup-table-loaded Phoenix withdrawal triple.
        let traderPda = wf.keys[4].pubkey.value
        let staticKeys = [vault.value, traderPda, phxAta.value, usdcAta.value]
        let lutWritable = [
            PhoenixDecoder.globalConfig,
            PhoenixDecoder.perpAssetMap,
            PhoenixDecoder.globalVault,
            PhoenixDecoder.gtiHeader,
            PhoenixDecoder.atbHeader,
            PhoenixDecoder.withdrawQueue,
            PhoenixDecoder.canonicalMint,
            PhoenixDecoder.emberVault,
        ]
        let lutReadonly = [
            PhoenixDecoder.eternalProgramId,
            PhoenixDecoder.logAuthority,
            PhoenixDecoder.emberProgramId,
            PhoenixDecoder.emberState,
            PhoenixDecoder.usdcMint,
            DecodePrograms.token,
        ]
        let table = LookupTable(
            address: try Address(PhoenixDecoder.perpAssetMap),
            authority: nil,
            deactivationSlot: try U64("18446744073709551615"),
            lastExtendedSlot: 0,
            lastExtendedSlotStartIndex: 0,
            addresses: try (lutWritable + lutReadonly).map { try Address($0) }
        )
        let allKeys = staticKeys + lutWritable + lutReadonly
        func keyIdx(_ addr: String) throws -> UInt8 {
            let idx = try XCTUnwrap(allKeys.firstIndex(of: addr))
            return UInt8(idx)
        }
        func makeStoredIx(_ ix: Ix) throws -> StoredInstruction {
            StoredInstruction(
                programIdIndex: try keyIdx(ix.programId.value),
                accountIndexes: try ix.keys.map { try keyIdx($0.pubkey.value) },
                data: try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
            )
        }
        let message = StoredMessage(
            numSigners: 1,
            numWritableSigners: 0,
            numWritableNonSigners: 3,
            accountKeys: staticKeys,
            instructions: [try makeStoredIx(approve), try makeStoredIx(wf), try makeStoredIx(ew)],
            addressTableLookups: [
                StoredAddressTableLookup(
                    accountKey: table.address.value,
                    writableIndexes: (0..<lutWritable.count).map { UInt8($0) },
                    readonlyIndexes: (lutWritable.count..<(lutWritable.count + lutReadonly.count)).map { UInt8($0) }
                ),
            ]
        )
        let decodedStored = try StoredMessages.decode(message, lookupTables: [table])
        XCTAssertTrue(decodedStored.flags.isEmpty)
        XCTAssertEqual(decodedStored.actions.count, 1)
        guard case .perpCollateral(let withdrawal) = decodedStored.actions[0] else {
            return XCTFail("Expected collapsed perp.collateral withdraw")
        }
        XCTAssertEqual(withdrawal.venue, .phoenix)
        XCTAssertEqual(withdrawal.direction, .withdraw)
        XCTAssertEqual(withdrawal.amount.value, "5.001468")
        XCTAssertEqual(withdrawal.account.value, traderPda)
    }
}
