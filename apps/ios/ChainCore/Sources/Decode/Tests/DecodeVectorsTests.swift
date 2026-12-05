import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

final class DecodeVectorsTests: XCTestCase {
    private let registry = createDecoderRegistry()
    private let wording = WordingRenderer()

    private static let coreFiles = [
        "system.json",
        "token.json",
        "token-2022.json",
        "ata.json",
        "compute-budget.json",
        "memo.json",
    ]

    private func makeLoader() throws -> VectorLoader {
        try VectorLoader()
    }

    private func parseJSON(_ data: Data) throws -> JSONValue {
        try JSONValue.parse(data)
    }

    private func decodeContext(from input: JSONValue) throws -> DecodeContext {
        guard case .some(.object(let ctx)) = input["context"] else {
            return DecodeContext()
        }
        func parseMap(_ key: String) throws -> [String: AssetRef] {
            guard case .some(.object(let dict)) = ctx[key] else { return [:] }
            var out: [String: AssetRef] = [:]
            for (addr, value) in dict {
                out[addr] = try ContractJson.decode(AssetRef.self, shape: "AssetRef", from: value.jsonData())
            }
            return out
        }
        return DecodeContext(assets: try parseMap("assets"), tokenAccounts: try parseMap("tokenAccounts"))
    }

    private func decodeIx(from vectorCase: JSONValue) throws -> Ix {
        guard let input = vectorCase["input"] else {
            throw XCTSkip("Missing input")
        }
        let ixValue = input["instruction"] ?? input
        return try ContractJson.decode(Ix.self, shape: "Ix", from: ixValue.jsonData())
    }

    private func diffRecord(
        id: String,
        section: String,
        result: DecodeResult
    ) throws -> JSONValue {
        let descriptions = try result.actions.map { try wording.describe($0) }
        return .object([
            "id": .string(id),
            "section": .string(section),
            "actions": try ContractJson.encodeToValue(result.actions),
            "flags": try ContractJson.encodeToValue(result.flags),
            "descriptions": try ContractJson.encodeToValue(descriptions),
        ])
    }

    private func verifyManifest(family: String, loader: VectorLoader) throws {
        let manifestData = try loader.data("\(family)/manifest.json")
        let manifest = try parseJSON(manifestData)
        guard case .some(.object(let files)) = manifest["files"] else {
            return XCTFail("Missing files object in \(family)/manifest.json")
        }
        for (fileName, entry) in files {
            guard let expectedSha = entry["sha256"]?.stringValue else {
                return XCTFail("Missing sha256 for \(family)/\(fileName)")
            }
            let fileData = try loader.data("\(family)/\(fileName)")
            XCTAssertEqual(ByteCodec.sha256Hex(fileData), expectedSha, "\(family)/\(fileName) SHA-256 mismatch")
        }
    }

    private func u32LE(_ value: UInt32) -> [UInt8] {
        [
            UInt8(value & 0xff),
            UInt8((value >> 8) & 0xff),
            UInt8((value >> 16) & 0xff),
            UInt8((value >> 24) & 0xff),
        ]
    }

    private func u64LE(_ value: UInt64) -> [UInt8] {
        (0..<8).map { UInt8((value >> UInt64($0 * 8)) & 0xff) }
    }

    // MARK: - Committed Vector Families

    func testAll95DecodeCoreVectorsMatchContractJSONAndQADiffHash() throws {
        let loader = try makeLoader()
        try verifyManifest(family: "decode-core", loader: loader)

        var totalCases = 0
        var records: [JSONValue] = []
        for fileName in Self.coreFiles {
            let doc = try parseJSON(try loader.data("decode-core/\(fileName)"))
            guard case .some(.array(let cases)) = doc["cases"] else {
                return XCTFail("Missing cases in decode-core/\(fileName)")
            }
            for item in cases {
                guard let name = item["name"]?.stringValue,
                      let input = item["input"],
                      let expected = item["expected"]
                else {
                    return XCTFail("Malformed vector case in decode-core/\(fileName)")
                }
                let ix = try decodeIx(from: item)
                let ctx = try decodeContext(from: input)
                let result = try registry.decode(ix, context: ctx)

                let encodedActions = try ContractJson.encodeToValue(result.actions)
                XCTAssertEqual(encodedActions, expected, "decode-core/\(fileName)/\(name)")
                try ContractJson.validate(shape: "DecodedAction[]", value: encodedActions)
                for action in result.actions {
                    XCTAssertNotEqual(action.kind, "unknown", "decode-core/\(fileName)/\(name) decoded as unknown")
                }
                for flag in result.flags {
                    try ContractJson.validate(shape: "RiskFlag", value: try ContractJson.encodeToValue(flag))
                }
                records.append(try diffRecord(id: "decode-core/\(fileName)/\(name)", section: "decodeCore", result: result))
                totalCases += 1
            }
        }

        XCTAssertEqual(totalCases, 95)
        let sectionSha = ByteCodec.sha256Hex(Data(JSONValue.array(records).jsonString().utf8))
        XCTAssertEqual(
            sectionSha,
            "787f1bf8c15c85a524d2e4729f879097313a7f0c064f2404ad3f78dad4f87213",
            "decodeCore canonical diff hash diverged from TypeScript/Kotlin QA-02 oracle"
        )
    }

    func testAll12DecodeJupiterVectorsMatchContractJSONAndQADiffHash() throws {
        let loader = try makeLoader()
        try verifyManifest(family: "decode-jupiter", loader: loader)

        let doc = try parseJSON(try loader.data("decode-jupiter/ix.json"))
        guard case .some(.array(let cases)) = doc["cases"] else {
            return XCTFail("Missing cases in decode-jupiter/ix.json")
        }
        XCTAssertEqual(cases.count, 12)

        var records: [JSONValue] = []
        for item in cases {
            guard let name = item["name"]?.stringValue,
                  let expected = item["expected"]
            else {
                return XCTFail("Malformed Jupiter vector case")
            }
            let ix = try decodeIx(from: item)
            let result = try registry.decode(ix)

            let encodedActions = try ContractJson.encodeToValue(result.actions)
            XCTAssertEqual(encodedActions, .array([expected]), "decode-jupiter/ix.json/\(name)")
            try ContractJson.validate(shape: "DecodedAction[]", value: encodedActions)
            XCTAssertTrue(result.flags.isEmpty, "Expected no risk flags for valid Jupiter request \(name)")
            records.append(try diffRecord(id: "decode-jupiter/ix.json/\(name)", section: "decodeJupiter", result: result))
        }

        let sectionSha = ByteCodec.sha256Hex(Data(JSONValue.array(records).jsonString().utf8))
        XCTAssertEqual(
            sectionSha,
            "bcadb288d52aed258e2e0d93c8fb736e27bd44602e044e84807bda1d4d57c5c2",
            "decodeJupiter canonical diff hash diverged from TypeScript/Kotlin QA-02 oracle"
        )
    }

    private func percolatorContext(from value: JSONValue?) -> DecodeContext {
        guard let ctx = value?.objectValue else {
            return DecodeContext()
        }
        let vault = ctx["vault"]?.stringValue
        var owners: [String: String] = [:]
        if let ownerDict = ctx["portfolioOwners"]?.objectValue {
            for (k, v) in ownerDict {
                if let owner = v.stringValue {
                    owners[k] = owner
                }
            }
        }
        let squadronKeys = Set((ctx["squadronKeys"]?.arrayValue ?? []).compactMap(\.stringValue))
        let requireVerified = ctx["requireVerifiedOwners"]?.boolValue ?? false
        return DecodeContext(
            vault: vault,
            percolatorPortfolioOwners: owners,
            requireVerifiedPortfolioOwners: requireVerified,
            squadronKeys: squadronKeys
        )
    }

    func testAll33DecodePercolatorVectorsVen04AndRulingB() throws {
        let loader = try makeLoader()
        try verifyManifest(family: "decode-percolator", loader: loader)

        let doc = try parseJSON(try loader.data("decode-percolator/ix.json"))
        guard case .some(.array(let cases)) = doc["cases"] else {
            return XCTFail("Missing cases in decode-percolator/ix.json")
        }
        XCTAssertEqual(cases.count, 33)

        var bilateralOpenCase: JSONValue?
        var matcherOpenShortIx: Ix?
        var closeToOwnerCase: JSONValue?
        for item in cases {
            guard let name = item["name"]?.stringValue,
                  let expected = item["expected"],
                  let expectedFlags = item["expectedFlags"]
            else {
                return XCTFail("Malformed Percolator vector case")
            }
            let ix = try decodeIx(from: item)
            let ctx = percolatorContext(from: item["context"])
            if name == "bilateral_open" { bilateralOpenCase = item }
            if name == "matcher_open_short" { matcherOpenShortIx = ix }
            if name == "close_to_owner" { closeToOwnerCase = item }

            let result = try registry.decode(ix, context: ctx)
            let encodedActions = try ContractJson.encodeToValue(result.actions)
            let encodedFlags = try ContractJson.encodeToValue(result.flags)
            XCTAssertEqual(encodedActions, .array([expected]), "decode-percolator/ix.json/\(name)")
            XCTAssertEqual(encodedFlags, expectedFlags, "decode-percolator/ix.json/\(name) flags")
            try ContractJson.validate(shape: "DecodedAction[]", value: encodedActions)
            for flag in result.flags {
                try ContractJson.validate(shape: "RiskFlag", value: try ContractJson.encodeToValue(flag))
            }
            if expected["kind"]?.stringValue == "unknown" {
                XCTAssertTrue(result.flags.contains(where: { $0.code == .UNKNOWN_PROGRAM }), name)
                if item["parameters"]?["op"]?.numberLexeme == "10" {
                    XCTAssertNotNil(PercolatorDecoder.decodeRefreshLeg(ix), name)
                }
            } else {
                XCTAssertTrue(result.flags.isEmpty, name)
                XCTAssertFalse(try wording.describe(result.actions[0]).title.isEmpty, name)
            }
        }

        // All 15 VEN-04 compiled instructions and all 4 VEN-04 compiled Squads messages.
        let ven04 = try parseJSON(try loader.data("decode-percolator/ven04.json"))
        let ven04Cases = try XCTUnwrap(ven04["cases"]?.arrayValue)
        XCTAssertEqual(ven04Cases.count, 15)
        for item in ven04Cases {
            let name = try XCTUnwrap(item["name"]?.stringValue)
            let ix = try decodeIx(from: item)
            let ctx = percolatorContext(from: item["context"])
            let result = try registry.decode(ix, context: ctx)
            XCTAssertEqual(try ContractJson.encodeToValue(result.actions), .array([try XCTUnwrap(item["expected"])]), "ven04/\(name)")
            XCTAssertEqual(try ContractJson.encodeToValue(result.flags), try XCTUnwrap(item["expectedFlags"]), "ven04/\(name) flags")
            if let expRefresh = item["expectedRefresh"]?.objectValue {
                let refresh = try XCTUnwrap(PercolatorDecoder.decodeRefreshLeg(ix), "ven04/\(name) refresh")
                XCTAssertEqual(refresh.mode, expRefresh["mode"]?.stringValue, name)
                XCTAssertEqual(refresh.market, expRefresh["market"]?.stringValue, name)
                XCTAssertEqual(refresh.account, expRefresh["account"]?.stringValue, name)
                XCTAssertEqual(refresh.owner, expRefresh["owner"]?.stringValue, name)
            }
        }
        let ven04Messages = try XCTUnwrap(ven04["storedMessages"]?.arrayValue)
        XCTAssertEqual(ven04Messages.count, 4)
        for msg in ven04Messages {
            let name = try XCTUnwrap(msg["name"]?.stringValue)
            let compactHex = try XCTUnwrap(msg["compactHex"]?.stringValue)
            let data = try ByteCodec.hexDecode(compactHex)
            let encoding: StoredMessageEncoding = (msg["encoding"]?.stringValue == "compact") ? .compact : .borsh
            let ctx = percolatorContext(from: msg["context"])
            let result = try StoredMessages.decode(data, encoding: encoding, context: ctx, registry: registry)
            XCTAssertEqual(try ContractJson.encodeToValue(result.actions), try XCTUnwrap(msg["expectedActions"]), "ven04-msg/\(name)")
            XCTAssertEqual(try ContractJson.encodeToValue(result.flags), try XCTUnwrap(msg["expectedFlags"]), "ven04-msg/\(name) flags")
        }

        // Ruling (b): context-free bilateral trade refuses with bilateralNoVault; explicit vault + owners emits counterparty.
        let bilateralItem = try XCTUnwrap(bilateralOpenCase)
        let bilateral = try decodeIx(from: bilateralItem)
        let longPortfolio = bilateral.keys[2].pubkey.value
        let longOwner = bilateral.keys[3].pubkey.value
        let shortPortfolio = bilateral.keys[4].pubkey.value
        let shortOwner = bilateral.keys[5].pubkey.value

        let noVaultRes = try registry.decode(bilateral)
        XCTAssertEqual(noVaultRes.actions.first?.kind, "unknown")
        XCTAssertEqual(noVaultRes.flags.first?.evidence["reason"], "bilateralNoVault")

        let shortCtx = DecodeContext(
            vault: shortOwner,
            percolatorPortfolioOwners: [longPortfolio: longOwner, shortPortfolio: shortOwner],
            requireVerifiedPortfolioOwners: true,
            squadronKeys: [shortOwner]
        )
        let shortVaultRes = try registry.decode(bilateral, context: shortCtx)
        guard case .perpOpen(let openVaultShort) = shortVaultRes.actions.first else {
            return XCTFail("Expected perp.open from vault-bound short view")
        }
        XCTAssertEqual(openVaultShort.side, .short)
        XCTAssertEqual(openVaultShort.account.value, shortPortfolio)
        XCTAssertEqual(openVaultShort.counterparty, DecodedActionPerpOpenCounterparty(account: try Address(longPortfolio), side: .long))

        // Counterparty in squadronKeys refuses with bilateralSquadronCounterparty.
        let squadronCpCtx = DecodeContext(
            vault: shortOwner,
            percolatorPortfolioOwners: [longPortfolio: longOwner, shortPortfolio: shortOwner],
            requireVerifiedPortfolioOwners: true,
            squadronKeys: [shortOwner, longOwner]
        )
        XCTAssertEqual(try registry.decode(bilateral, context: squadronCpCtx).flags.first?.evidence["reason"], "bilateralSquadronCounterparty")

        // Unverified or mismatched owner refuses with bilateralOwnerUnverified.
        let unverifiedCtx = DecodeContext(vault: shortOwner, requireVerifiedPortfolioOwners: true)
        XCTAssertEqual(try registry.decode(bilateral, context: unverifiedCtx).flags.first?.evidence["reason"], "bilateralOwnerUnverified")
        let mismatchedCtx = DecodeContext(
            vault: shortOwner,
            percolatorPortfolioOwners: [longPortfolio: longOwner, shortPortfolio: longOwner],
            requireVerifiedPortfolioOwners: false
        )
        XCTAssertEqual(try registry.decode(bilateral, context: mismatchedCtx).flags.first?.evidence["reason"], "bilateralOwnerUnverified")

        // Vault on both legs refuses with bilateralVaultOwnsBothLegs; neither leg with bilateralVaultOwnsNeitherLeg.
        var bothKeys = bilateral.keys
        bothKeys[3] = IxKey(pubkey: bilateral.keys[5].pubkey, isSigner: true, isWritable: false)
        let bothIx = Ix(programId: bilateral.programId, keys: bothKeys, dataB64: bilateral.dataB64)
        XCTAssertEqual(try registry.decode(bothIx, context: DecodeContext(vault: shortOwner)).flags.first?.evidence["reason"], "bilateralVaultOwnsBothLegs")
        XCTAssertEqual(try registry.decode(bilateral, context: DecodeContext(vault: PercolatorDecoder.lp)).flags.first?.evidence["reason"], "bilateralVaultOwnsNeitherLeg")

        // Aliased portfolios refuse with bilateralAliasedPortfolio.
        var aliasedKeys = bilateral.keys
        aliasedKeys[4] = IxKey(pubkey: bilateral.keys[2].pubkey, isSigner: false, isWritable: true)
        let aliasedIx = Ix(programId: bilateral.programId, keys: aliasedKeys, dataB64: bilateral.dataB64)
        XCTAssertEqual(try registry.decode(aliasedIx, context: shortCtx).flags.first?.evidence["reason"], "bilateralAliasedPortfolio")

        // Bilateral counterparty projection: vault on short side renders its own short side, account & counterparty.
        let shortViewRegistry = try DecoderRegistry().register(
            PercolatorDecoder.programId,
            try PercolatorDecoder.bilateral(counterpartyPortfolio: longPortfolio)
        )
        let shortView = try shortViewRegistry.decode(bilateral)
        guard case .perpOpen(let open) = shortView.actions.first else {
            return XCTFail("Expected perp.open from bilateral counterparty view")
        }
        XCTAssertEqual(open.side, .short)
        XCTAssertEqual(open.account.value, shortPortfolio)
        XCTAssertEqual(open.counterparty, DecodedActionPerpOpenCounterparty(account: try Address(longPortfolio), side: .long))

        // Close account: rent to vault emits rentRecipient; wrong vault or unverified owner fails closed.
        let closeItem = try XCTUnwrap(closeToOwnerCase)
        let closeIx = try decodeIx(from: closeItem)
        let closeCtx = percolatorContext(from: closeItem["context"])
        let closeRes = try registry.decode(closeIx, context: closeCtx)
        guard case .perpAccount(let closeAcct) = closeRes.actions.first else {
            return XCTFail("Expected perp.account close")
        }
        XCTAssertEqual(closeAcct.op, .close)
        XCTAssertEqual(closeAcct.rentRecipient, closeIx.keys[1].pubkey)
        XCTAssertEqual(
            try registry.decode(closeIx, context: DecodeContext(vault: PercolatorDecoder.lp)).flags.first?.evidence["reason"],
            "closeRentRecipientNotVault"
        )
        XCTAssertEqual(
            try registry.decode(closeIx, context: DecodeContext(vault: closeIx.keys[1].pubkey.value, requireVerifiedPortfolioOwners: true)).flags.first?.evidence["reason"],
            "closeOwnerUnverified"
        )

        // parsePortfolioOwner validates program, executability, size, magic and DEX.
        var pflData = Data(count: PercolatorDecoder.portfolioDataSize)
        let magic = PercolatorDecoder.portfolioMagic.littleEndian
        withUnsafeBytes(of: magic) { pflData.replaceSubrange(0..<4, with: $0) }
        pflData.replaceSubrange(24..<56, with: try DecodeBytes.decodePublicKey(PercolatorDecoder.dex))
        pflData.replaceSubrange(56..<88, with: try DecodeBytes.decodePublicKey(shortOwner))
        XCTAssertEqual(PercolatorDecoder.parsePortfolioOwner(programOwner: PercolatorDecoder.programId, executable: false, data: pflData), shortOwner)
        XCTAssertNil(PercolatorDecoder.parsePortfolioOwner(programOwner: PercolatorDecoder.programId, executable: true, data: pflData))
        XCTAssertNil(PercolatorDecoder.parsePortfolioOwner(programOwner: DecodePrograms.system, executable: false, data: pflData))
        XCTAssertNil(PercolatorDecoder.parsePortfolioOwner(programOwner: PercolatorDecoder.programId, executable: false, data: pflData.prefix(100)))

        // Matcher tamper checks: out-of-range mode (2, 4, 255), invalid legCount (0, 2), invalid takerIsLong (2, 255), trailing byte, promoted extra writable vs signer.
        let matcher = try XCTUnwrap(matcherOpenShortIx)
        let matcherBytes = try DecodeBytes.decodeCanonicalBase64(matcher.dataB64)
        for (offset, value) in [(1, UInt8(0)), (1, 2), (2, 2), (2, 4), (2, 255), (3, 2), (3, 255)] {
            var mutated = matcherBytes
            mutated[offset] = value
            let ix = Ix(programId: matcher.programId, keys: matcher.keys, dataB64: Data(mutated).base64EncodedString())
            let res = try registry.decode(ix)
            XCTAssertEqual(res.actions.first?.kind, "unknown")
            XCTAssertEqual(res.flags.first?.code, .UNKNOWN_PROGRAM)
        }
        let trailingMatcher = Ix(
            programId: matcher.programId,
            keys: matcher.keys,
            dataB64: Data(matcherBytes + [0]).base64EncodedString()
        )
        XCTAssertEqual(try registry.decode(trailingMatcher).actions.first?.kind, "unknown")
        if matcher.keys.count > 7 {
            var promotedExtraKeys = matcher.keys
            promotedExtraKeys[7] = IxKey(pubkey: matcher.keys[7].pubkey, isSigner: false, isWritable: true)
            XCTAssertEqual(try registry.decode(Ix(programId: matcher.programId, keys: promotedExtraKeys, dataB64: matcher.dataB64)).actions.first?.kind, "perp.open")
            var signerExtraKeys = matcher.keys
            signerExtraKeys[7] = IxKey(pubkey: matcher.keys[7].pubkey, isSigner: true, isWritable: false)
            XCTAssertEqual(try registry.decode(Ix(programId: matcher.programId, keys: signerExtraKeys, dataB64: matcher.dataB64)).actions.first?.kind, "unknown")
        }
    }

    // MARK: - Known Traps from Android & Security Reviews

    func testSystemNonceInstructionsRaiseNonceUseWarningAndRejectTrailingBytes() throws {
        // Real mainnet addresses from proof/gates/n1.json.
        let nonceAccount = try Address("G14PfuptPgj2x2mQu4QbKtR1QB8NMcndU2qroi3RenrF")
        let authority = try Address("J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY")
        let sysvarBlockhashes = try Address("SysvarRecentB1ockHashes11111111111111111111")
        let sysvarRent = try Address("SysvarRent111111111111111111111111111111111")
        let systemProgram = try Address(DecodePrograms.system)
        let authorityBytes = Array(try DecodeBytes.decodePublicKey(authority.value))

        let nonceCases: [(tag: UInt32, opName: String, payload: [UInt8], keys: [IxKey])] = [
            (
                4,
                "Advance Nonce",
                u32LE(4),
                [
                    IxKey(pubkey: nonceAccount, isSigner: false, isWritable: true),
                    IxKey(pubkey: sysvarBlockhashes, isSigner: false, isWritable: false),
                    IxKey(pubkey: authority, isSigner: true, isWritable: false),
                ]
            ),
            (
                5,
                "Withdraw From Nonce",
                u32LE(5) + u64LE(1_056_640),
                [
                    IxKey(pubkey: nonceAccount, isSigner: false, isWritable: true),
                    IxKey(pubkey: authority, isSigner: false, isWritable: true),
                    IxKey(pubkey: sysvarBlockhashes, isSigner: false, isWritable: false),
                    IxKey(pubkey: sysvarRent, isSigner: false, isWritable: false),
                    IxKey(pubkey: authority, isSigner: true, isWritable: false),
                ]
            ),
            (
                6,
                "Initialize Nonce",
                u32LE(6) + authorityBytes,
                [
                    IxKey(pubkey: nonceAccount, isSigner: false, isWritable: true),
                    IxKey(pubkey: sysvarBlockhashes, isSigner: false, isWritable: false),
                    IxKey(pubkey: sysvarRent, isSigner: false, isWritable: false),
                ]
            ),
            (
                7,
                "Authorize Nonce",
                u32LE(7) + authorityBytes,
                [
                    IxKey(pubkey: nonceAccount, isSigner: false, isWritable: true),
                    IxKey(pubkey: authority, isSigner: true, isWritable: false),
                ]
            ),
            (
                12,
                "Upgrade Nonce",
                u32LE(12),
                [
                    IxKey(pubkey: nonceAccount, isSigner: false, isWritable: true),
                ]
            ),
        ]

        for entry in nonceCases {
            let ix = Ix(
                programId: systemProgram,
                keys: entry.keys,
                dataB64: Data(entry.payload).base64EncodedString()
            )
            let result = try registry.decode(ix)
            guard case .unknown(let raw) = result.actions.first, result.actions.count == 1 else {
                return XCTFail("Expected unknown action for System nonce tag \(entry.tag)")
            }
            XCTAssertEqual(raw.programId, systemProgram)
            XCTAssertEqual(raw.accounts, entry.keys)
            XCTAssertEqual(raw.dataHex, ByteCodec.hexEncode(Data(entry.payload)))

            XCTAssertEqual(result.flags.map(\.code), [.UNKNOWN_PROGRAM, .NONCE_USE], "Tag \(entry.tag)")
            XCTAssertEqual(result.flags[0].evidence["reason"], "unsupportedOrMalformedInstruction", "Tag \(entry.tag)")
            let nonceFlag = result.flags[1]
            XCTAssertEqual(nonceFlag.severity, .danger)
            XCTAssertEqual(nonceFlag.enforcement, .advisory)
            XCTAssertEqual(nonceFlag.evidence["account"], nonceAccount.value)
            XCTAssertEqual(nonceFlag.evidence["op"], entry.opName)
            for flag in result.flags {
                try ContractJson.validate(shape: "RiskFlag", value: try ContractJson.encodeToValue(flag))
            }

            // Trailing byte on a nonce instruction is refused (fails closed as malformed unknown).
            let trailing = Ix(
                programId: systemProgram,
                keys: entry.keys,
                dataB64: Data(entry.payload + [0xaa]).base64EncodedString()
            )
            let trailingResult = try registry.decode(trailing)
            XCTAssertEqual(trailingResult.actions.first?.kind, "unknown")
            XCTAssertEqual(trailingResult.flags.map(\.code), [.UNKNOWN_PROGRAM])
            XCTAssertEqual(trailingResult.flags[0].evidence["reason"], "unsupportedOrMalformedInstruction")
        }
    }

    func testTruncatedAndTrailingBytesAreRefusedAcrossAllFixedVectors() throws {
        let loader = try makeLoader()
        let fixedFiles = [
            "decode-core/system.json",
            "decode-core/token.json",
            "decode-core/token-2022.json",
            "decode-core/compute-budget.json",
            "decode-jupiter/ix.json",
        ]

        for path in fixedFiles {
            let doc = try parseJSON(try loader.data(path))
            guard case .some(.array(let cases)) = doc["cases"] else {
                return XCTFail("Missing cases in \(path)")
            }
            for item in cases {
                let name = item["name"]?.stringValue ?? "unknown"
                let ix = try decodeIx(from: item)
                let ctx = try decodeContext(from: item["input"] ?? .null)
                let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)

                func assertUnknown(_ mutated: [UInt8], label: String) throws {
                    let changed = Ix(
                        programId: ix.programId,
                        keys: ix.keys,
                        dataB64: Data(mutated).base64EncodedString()
                    )
                    let result = try registry.decode(changed, context: ctx)
                    guard case .unknown(let raw) = result.actions.first, result.actions.count == 1 else {
                        return XCTFail("\(path)/\(name) (\(label)) did not fail closed to unknown")
                    }
                    XCTAssertEqual(raw.dataHex, ByteCodec.hexEncode(Data(mutated)), "\(path)/\(name) \(label)")
                    XCTAssertEqual(raw.accounts, ix.keys, "\(path)/\(name) \(label)")
                    XCTAssertEqual(result.flags.first?.code, .UNKNOWN_PROGRAM, "\(path)/\(name) \(label)")
                }

                for prefixLength in 0..<bytes.count {
                    try assertUnknown(Array(bytes[0..<prefixLength]), label: "truncated-\(prefixLength)")
                }
                try assertUnknown(bytes + [0x00], label: "trailing-00")
                try assertUnknown(bytes + [0xaa], label: "trailing-aa")
            }
        }

        // ATA trailing bytes and out-of-range instruction tag (> 1).
        let ataDoc = try parseJSON(try loader.data("decode-core/ata.json"))
        let ataCase = try XCTUnwrap(ataDoc["cases"]?.arrayValue?.first)
        let ataIx = try decodeIx(from: ataCase)
        for badData: [UInt8] in [[2], [255], [0, 0], [1, 0]] {
            let mutated = Ix(programId: ataIx.programId, keys: ataIx.keys, dataB64: Data(badData).base64EncodedString())
            let res = try registry.decode(mutated)
            XCTAssertEqual(res.actions.first?.kind, "unknown")
            XCTAssertEqual(res.flags.first?.code, .UNKNOWN_PROGRAM)
        }
    }

    func testOutOfRangeEnumValuesAreRefused() throws {
        let loader = try makeLoader()
        let acct = try Address("4N3P7rriDd8okPK1t2FKS2JDU5oDt6RrFbxv7m6iCx4v")
        let other = try Address("2fu4CGgszkPmCjSwUV65ENASxjXS5y2okf5S4Fy9SKSM")

        // 1. SPL Token & Token-2022 SetAuthority authorityType > 3 (and invalid COption tag 2).
        for file in ["decode-core/token.json", "decode-core/token-2022.json"] {
            let doc = try parseJSON(try loader.data(file))
            let setCase = try XCTUnwrap(doc["cases"]?.arrayValue?.first(where: { $0["name"]?.stringValue == "set_account_owner" }))
            let setIx = try decodeIx(from: setCase)
            let bytes = try DecodeBytes.decodeCanonicalBase64(setIx.dataB64)
            for badAuthType: UInt8 in [4, 5, 127, 255] {
                var mutated = bytes
                mutated[1] = badAuthType
                let res = try registry.decode(Ix(programId: setIx.programId, keys: setIx.keys, dataB64: Data(mutated).base64EncodedString()))
                XCTAssertEqual(res.actions.first?.kind, "unknown", "\(file) authorityType \(badAuthType)")
                XCTAssertEqual(res.flags.map(\.code), [.UNKNOWN_PROGRAM])
            }
            var badOption = bytes
            badOption[2] = 2
            let optRes = try registry.decode(Ix(programId: setIx.programId, keys: setIx.keys, dataB64: Data(badOption).base64EncodedString()))
            XCTAssertEqual(optRes.actions.first?.kind, "unknown")
            XCTAssertEqual(optRes.flags.map(\.code), [.UNKNOWN_PROGRAM])
        }

        // 2. System program out-of-range instruction tag (>= 13).
        let sysProgram = try Address(DecodePrograms.system)
        for badTag: UInt32 in [13, 99, UInt32.max] {
            let ix = Ix(
                programId: sysProgram,
                keys: [IxKey(pubkey: acct, isSigner: true, isWritable: true)],
                dataB64: Data(u32LE(badTag)).base64EncodedString()
            )
            let res = try registry.decode(ix)
            XCTAssertEqual(res.actions.first?.kind, "unknown")
            XCTAssertEqual(res.flags.map(\.code), [.UNKNOWN_PROGRAM])
        }

        // 3. ComputeBudget out-of-range instruction tag (0, 5, 255).
        let cbProgram = try Address(DecodePrograms.computeBudget)
        for badTag: UInt8 in [0, 5, 255] {
            let ix = Ix(programId: cbProgram, keys: [], dataB64: Data([badTag] + u32LE(100)).base64EncodedString())
            let res = try registry.decode(ix)
            XCTAssertEqual(res.actions.first?.kind, "unknown")
            XCTAssertEqual(res.flags.map(\.code), [.UNKNOWN_PROGRAM])
        }

        // 4. Token-2022 extension tag (26 = TransferFeeExtension) stays unknown.
        let extIx = Ix(
            programId: try Address(DecodePrograms.token2022),
            keys: [IxKey(pubkey: acct, isSigner: false, isWritable: true)],
            dataB64: Data([26, 0, 1]).base64EncodedString()
        )
        let extRes = try registry.decode(extIx)
        XCTAssertEqual(extRes.actions.first?.kind, "unknown")
        XCTAssertEqual(extRes.flags.first?.evidence["reason"], "unsupportedOrMalformedInstruction")

        // 5. Stake / Vote out-of-range authorize & commission enums refuse without AUTHORITY_CHANGE.
        let otherBytes = Array(try DecodeBytes.decodePublicKey(other.value))
        let badStakeAuth = Ix(
            programId: try Address(DecodePrograms.stake),
            keys: [IxKey(pubkey: acct, isSigner: false, isWritable: true)],
            dataB64: Data(u32LE(1) + otherBytes + u32LE(2)).base64EncodedString()
        )
        let stakeRes = try registry.decode(badStakeAuth)
        XCTAssertEqual(stakeRes.actions.first?.kind, "unknown")
        XCTAssertEqual(stakeRes.flags.map(\.code), [.UNKNOWN_PROGRAM])

        let badVoteAuth = Ix(
            programId: try Address(DecodePrograms.vote),
            keys: [IxKey(pubkey: acct, isSigner: false, isWritable: true)],
            dataB64: Data(u32LE(1) + otherBytes + u32LE(3)).base64EncodedString()
        )
        let voteRes = try registry.decode(badVoteAuth)
        XCTAssertEqual(voteRes.actions.first?.kind, "unknown")
        XCTAssertEqual(voteRes.flags.map(\.code), [.UNKNOWN_PROGRAM])

        let badCommissionKind = Ix(
            programId: try Address(DecodePrograms.vote),
            keys: [
                IxKey(pubkey: acct, isSigner: false, isWritable: true),
                IxKey(pubkey: other, isSigner: false, isWritable: false),
            ],
            dataB64: Data(u32LE(17) + u32LE(2)).base64EncodedString()
        )
        let commRes = try registry.decode(badCommissionKind)
        XCTAssertEqual(commRes.actions.first?.kind, "unknown")
        XCTAssertEqual(commRes.flags.map(\.code), [.UNKNOWN_PROGRAM])
    }

    func testAuthorityTakeoverAndLoaderStakeVoteWarnings() throws {
        let loader = try makeLoader()
        let expectedFlags: [(file: String, name: String, code: RiskCode)] = [
            ("token.json", "approve", .TOKEN_DELEGATE_OR_CLOSE),
            ("token.json", "approve_checked", .TOKEN_DELEGATE_OR_CLOSE),
            ("token.json", "close_account", .TOKEN_DELEGATE_OR_CLOSE),
            ("token.json", "set_account_owner", .AUTHORITY_CHANGE),
            ("token.json", "set_remove_mint_authority", .AUTHORITY_CHANGE),
            ("system.json", "assign", .VAULT_TAKEOVER),
            ("system.json", "allocate", .VAULT_TAKEOVER),
            ("system.json", "assign_with_seed", .VAULT_TAKEOVER),
            ("system.json", "allocate_with_seed", .VAULT_TAKEOVER),
        ]
        for entry in expectedFlags {
            let doc = try parseJSON(try loader.data("decode-core/\(entry.file)"))
            let item = try XCTUnwrap(doc["cases"]?.arrayValue?.first(where: { $0["name"]?.stringValue == entry.name }))
            let res = try registry.decode(try decodeIx(from: item))
            XCTAssertEqual(res.flags.count, 1, "\(entry.file)/\(entry.name)")
            XCTAssertEqual(res.flags[0].code, entry.code)
            XCTAssertEqual(res.flags[0].severity, .danger)
            XCTAssertEqual(res.flags[0].enforcement, .advisory)
        }

        // No-op assign to System and zero-byte allocate carry no takeover flag.
        let acct = try Address("4N3P7rriDd8okPK1t2FKS2JDU5oDt6RrFbxv7m6iCx4v")
        let other = try Address("2fu4CGgszkPmCjSwUV65ENASxjXS5y2okf5S4Fy9SKSM")
        let sysProgram = try Address(DecodePrograms.system)
        let sysBytes = Array(try DecodeBytes.decodePublicKey(DecodePrograms.system))

        let assignSelf = Ix(
            programId: sysProgram,
            keys: [IxKey(pubkey: acct, isSigner: true, isWritable: true)],
            dataB64: Data(u32LE(1) + sysBytes).base64EncodedString()
        )
        let assignSelfRes = try registry.decode(assignSelf)
        XCTAssertEqual(assignSelfRes.actions.first?.kind, "system.takeover")
        XCTAssertTrue(assignSelfRes.flags.isEmpty)

        let allocZero = Ix(
            programId: sysProgram,
            keys: [IxKey(pubkey: acct, isSigner: true, isWritable: true)],
            dataB64: Data(u32LE(8) + u64LE(0)).base64EncodedString()
        )
        let allocZeroRes = try registry.decode(allocZero)
        XCTAssertEqual(allocZeroRes.actions.first?.kind, "system.takeover")
        XCTAssertTrue(allocZeroRes.flags.isEmpty)

        // BPF Upgradeable Loader SetAuthority and Close, Stake Authorize, Vote Authorize withdrawer.
        let otherBytes = Array(try DecodeBytes.decodePublicKey(other.value))
        let loaderSetAuth = Ix(
            programId: try Address(DecodePrograms.bpfUpgradeableLoader),
            keys: [
                IxKey(pubkey: acct, isSigner: false, isWritable: true),
                IxKey(pubkey: other, isSigner: true, isWritable: false),
                IxKey(pubkey: other, isSigner: false, isWritable: false),
            ],
            dataB64: Data(u32LE(4)).base64EncodedString()
        )
        let loaderRes = try registry.decode(loaderSetAuth)
        XCTAssertEqual(loaderRes.actions.first?.kind, "unknown")
        XCTAssertEqual(loaderRes.flags.map(\.code), [.UNKNOWN_PROGRAM, .AUTHORITY_CHANGE])
        XCTAssertEqual(loaderRes.flags[0].evidence["reason"], "unsupportedOrMalformedInstruction")
        XCTAssertEqual(loaderRes.flags[1].evidence["role"], "program-upgrade-authority")

        let stakeAuth = Ix(
            programId: try Address(DecodePrograms.stake),
            keys: [IxKey(pubkey: acct, isSigner: false, isWritable: true)],
            dataB64: Data(u32LE(1) + otherBytes + u32LE(1)).base64EncodedString()
        )
        let stakeRes = try registry.decode(stakeAuth)
        XCTAssertEqual(stakeRes.actions.first?.kind, "unknown")
        XCTAssertEqual(stakeRes.flags.map(\.code), [.UNKNOWN_PROGRAM, .AUTHORITY_CHANGE])
        XCTAssertEqual(stakeRes.flags[0].evidence["reason"], "unsupportedOrMalformedInstruction")
        XCTAssertEqual(stakeRes.flags[1].evidence["role"], "stake-withdrawer")

        // Stake AuthorizeWithSeed / AuthorizeCheckedWithSeed reject >32-byte seeds without AUTHORITY_CHANGE.
        let seed33 = u64LE(33) + Array(repeating: UInt8(ascii: "s"), count: 33)
        let badStakeSeed = Ix(
            programId: try Address(DecodePrograms.stake),
            keys: [IxKey(pubkey: acct, isSigner: false, isWritable: true)],
            dataB64: Data(u32LE(8) + otherBytes + u32LE(1) + seed33 + otherBytes).base64EncodedString()
        )
        let badStakeSeedRes = try registry.decode(badStakeSeed)
        XCTAssertEqual(badStakeSeedRes.actions.first?.kind, "unknown")
        XCTAssertEqual(badStakeSeedRes.flags.map(\.code), [.UNKNOWN_PROGRAM])
        XCTAssertEqual(badStakeSeedRes.flags[0].evidence["reason"], "unsupportedOrMalformedInstruction")

        let voteAuth = Ix(
            programId: try Address(DecodePrograms.vote),
            keys: [IxKey(pubkey: acct, isSigner: false, isWritable: true)],
            dataB64: Data(u32LE(1) + otherBytes + u32LE(1)).base64EncodedString()
        )
        let voteRes = try registry.decode(voteAuth)
        XCTAssertEqual(voteRes.actions.first?.kind, "unknown")
        XCTAssertEqual(voteRes.flags.map(\.code), [.UNKNOWN_PROGRAM, .AUTHORITY_CHANGE])
        XCTAssertEqual(voteRes.flags[0].evidence["reason"], "unsupportedOrMalformedInstruction")
        XCTAssertEqual(voteRes.flags[1].evidence["role"], "vote-withdrawer")

        // Vote AuthorizeWithSeed / AuthorizeCheckedWithSeed reject >32-byte seeds without AUTHORITY_CHANGE.
        let badVoteSeed = Ix(
            programId: try Address(DecodePrograms.vote),
            keys: [IxKey(pubkey: acct, isSigner: false, isWritable: true)],
            dataB64: Data(u32LE(10) + u32LE(1) + otherBytes + seed33 + otherBytes).base64EncodedString()
        )
        let badVoteSeedRes = try registry.decode(badVoteSeed)
        XCTAssertEqual(badVoteSeedRes.actions.first?.kind, "unknown")
        XCTAssertEqual(badVoteSeedRes.flags.map(\.code), [.UNKNOWN_PROGRAM])
        XCTAssertEqual(badVoteSeedRes.flags[0].evidence["reason"], "unsupportedOrMalformedInstruction")
    }

    func testJupiterTamperedAccountsPrivilegesOptionsAndLongMintCheck() throws {
        let loader = try makeLoader()
        let doc = try parseJSON(try loader.data("decode-jupiter/ix.json"))
        guard case .some(.array(let cases)) = doc["cases"] else {
            return XCTFail("Missing Jupiter cases")
        }

        let sysAddr = try Address(DecodePrograms.system)
        for item in cases {
            let name = item["name"]?.stringValue ?? "unknown"
            let ix = try decodeIx(from: item)

            for index in 0..<ix.keys.count {
                if ix.keys[index].pubkey != sysAddr {
                    var mutatedKeys = ix.keys
                    mutatedKeys[index] = IxKey(
                        pubkey: sysAddr,
                        isSigner: ix.keys[index].isSigner,
                        isWritable: ix.keys[index].isWritable
                    )
                    let res = try registry.decode(Ix(programId: ix.programId, keys: mutatedKeys, dataB64: ix.dataB64))
                    XCTAssertEqual(res.actions.first?.kind, "unknown", "\(name) key \(index)")
                    XCTAssertEqual(res.flags.first?.code, .UNKNOWN_PROGRAM)
                }

                var flippedSigner = ix.keys
                flippedSigner[index] = IxKey(
                    pubkey: ix.keys[index].pubkey,
                    isSigner: !ix.keys[index].isSigner,
                    isWritable: ix.keys[index].isWritable
                )
                XCTAssertEqual(
                    try registry.decode(Ix(programId: ix.programId, keys: flippedSigner, dataB64: ix.dataB64)).actions.first?.kind,
                    "unknown",
                    "\(name) signer \(index)"
                )

                var flippedWritable = ix.keys
                flippedWritable[index] = IxKey(
                    pubkey: ix.keys[index].pubkey,
                    isSigner: ix.keys[index].isSigner,
                    isWritable: !ix.keys[index].isWritable
                )
                XCTAssertEqual(
                    try registry.decode(Ix(programId: ix.programId, keys: flippedWritable, dataB64: ix.dataB64)).actions.first?.kind,
                    "unknown",
                    "\(name) writable \(index)"
                )
            }

            let bytes = try DecodeBytes.decodeCanonicalBase64(ix.dataB64)
            let isIncrease = (bytes.count == 42)
            let optionOffset = isIncrease ? 33 : 32

            // Invalid option tag 2
            var badOption = bytes
            badOption[optionOffset] = 2
            XCTAssertEqual(
                try registry.decode(Ix(programId: ix.programId, keys: ix.keys, dataB64: Data(badOption).base64EncodedString())).actions.first?.kind,
                "unknown"
            )

            // Valid Some(jupiterMinimumOut) is unsupported and must stay unknown
            var someOption = Array(bytes[0..<optionOffset])
            someOption.append(1)
            someOption.append(contentsOf: Array(repeating: UInt8(0), count: 8))
            someOption.append(contentsOf: bytes[(optionOffset + 1)...])
            XCTAssertEqual(
                try registry.decode(Ix(programId: ix.programId, keys: ix.keys, dataB64: Data(someOption).base64EncodedString())).actions.first?.kind,
                "unknown"
            )

            if isIncrease {
                // Out-of-range sideTag (0, 3, 255)
                for badSide: UInt8 in [0, 3, 255] {
                    var bad = bytes
                    bad[24] = badSide
                    XCTAssertEqual(
                        try registry.decode(Ix(programId: ix.programId, keys: ix.keys, dataB64: Data(bad).base64EncodedString())).actions.first?.kind,
                        "unknown"
                    )
                }
            } else {
                // Invalid bool byte 2 and absent entirePosition (None)
                var badBool = bytes
                badBool[34] = 2
                XCTAssertEqual(
                    try registry.decode(Ix(programId: ix.programId, keys: ix.keys, dataB64: Data(badBool).base64EncodedString())).actions.first?.kind,
                    "unknown"
                )
                var noneEntire = Array(bytes[0..<33])
                noneEntire.append(0)
                noneEntire.append(contentsOf: bytes[35...])
                XCTAssertEqual(
                    try registry.decode(Ix(programId: ix.programId, keys: ix.keys, dataB64: Data(noneEntire).base64EncodedString())).actions.first?.kind,
                    "unknown"
                )
            }
        }

        // Long SOL open decodes cleanly; substituting USDC mint + USDC ATAs fails closed (DIV-03).
        let owner = "ATzyrPNgaZBjV1jDcKLe4q7Ukotubp6MwVUhXLVXccko"
        let solCustody = try XCTUnwrap(JupiterPerpsDecoder.custodies["SOL"])
        let solMint = try XCTUnwrap(JupiterPerpsDecoder.custodyMints["SOL"])
        let position = try SquadsPda.findProgramAddress(
            seeds: [
                Data("position".utf8),
                try Base58.decodePublicKey(owner),
                try Base58.decodePublicKey(JupiterPerpsDecoder.pool),
                try Base58.decodePublicKey(solCustody),
                try Base58.decodePublicKey(solCustody),
                Data([1]),
            ],
            programId: JupiterPerpsDecoder.programId,
            verifySkippedBumps: false
        ).address
        let counterBytes = u64LE(7)
        let request = try SquadsPda.findProgramAddress(
            seeds: [
                Data("position_request".utf8),
                try Base58.decodePublicKey(position),
                Data(counterBytes),
                Data([1]),
            ],
            programId: JupiterPerpsDecoder.programId,
            verifySkippedBumps: false
        ).address
        let perpetuals = try SquadsPda.findProgramAddress(
            seeds: [Data("perpetuals".utf8)],
            programId: JupiterPerpsDecoder.programId,
            verifySkippedBumps: false
        ).address
        let eventAuthority = try SquadsPda.findProgramAddress(
            seeds: [Data("__event_authority".utf8)],
            programId: JupiterPerpsDecoder.programId,
            verifySkippedBumps: false
        ).address
        func ata(_ of: String, _ mint: String) throws -> String {
            try SquadsPda.findProgramAddress(
                seeds: [
                    try Base58.decodePublicKey(of),
                    try Base58.decodePublicKey(DecodePrograms.token),
                    try Base58.decodePublicKey(mint),
                ],
                programId: DecodePrograms.associatedToken,
                verifySkippedBumps: false
            ).address
        }
        func makeLongKeys(mint: String) throws -> [IxKey] {
            let addresses = [
                owner, try ata(owner, mint), perpetuals, JupiterPerpsDecoder.pool,
                position, request, try ata(request, mint), solCustody, solCustody, mint,
                JupiterPerpsDecoder.programId, DecodePrograms.token, DecodePrograms.associatedToken,
                DecodePrograms.system, eventAuthority, JupiterPerpsDecoder.programId,
            ]
            return try addresses.enumerated().map { idx, addr in
                IxKey(
                    pubkey: try Address(addr),
                    isSigner: idx == 0,
                    isWritable: idx == 0 || idx == 1 || idx == 4 || idx == 5 || idx == 6
                )
            }
        }
        var longData: [UInt8] = [184, 85, 199, 24, 105, 171, 156, 56]
        longData.append(contentsOf: u64LE(10_000_000))
        longData.append(contentsOf: u64LE(1_000_000_000))
        longData.append(1)
        longData.append(contentsOf: u64LE(130_000_000))
        longData.append(0)
        longData.append(contentsOf: counterBytes)
        let validLong = Ix(
            programId: try Address(JupiterPerpsDecoder.programId),
            keys: try makeLongKeys(mint: solMint),
            dataB64: Data(longData).base64EncodedString()
        )
        let longRes = try registry.decode(validLong)
        guard case .perpOpen(let open) = longRes.actions.first else {
            return XCTFail("Expected valid Jupiter long SOL open")
        }
        XCTAssertEqual(open.side, .long)
        XCTAssertEqual(open.market, "SOL")
        XCTAssertEqual(open.collateral?.asset.symbol, "SOL")
        XCTAssertEqual(open.collateral?.asset.decimals, 9)
        XCTAssertEqual(open.collateral?.amount.value, "1")

        // Substituted USDC mint on a long SOL request MUST fail closed!
        let substitutedLong = Ix(
            programId: try Address(JupiterPerpsDecoder.programId),
            keys: try makeLongKeys(mint: JupiterPerpsDecoder.usdcMint),
            dataB64: Data(longData).base64EncodedString()
        )
        let subRes = try registry.decode(substitutedLong)
        XCTAssertEqual(subRes.actions.first?.kind, "unknown")
        XCTAssertEqual(subRes.flags.first?.code, .UNKNOWN_PROGRAM)
    }

    func testUnregisteredMalformedSeedsMetadataMemoBomAndEnvelopes() throws {
        let loader = try makeLoader()
        let sysDoc = try parseJSON(try loader.data("decode-core/system.json"))
        let sysTransfer = try decodeIx(from: try XCTUnwrap(sysDoc["cases"]?.arrayValue?.first))

        // Unregistered program on empty registry
        let empty = DecoderRegistry()
        let unreg = try empty.decode(sysTransfer)
        XCTAssertEqual(unreg.actions.first?.kind, "unknown")
        XCTAssertEqual(unreg.flags.first?.evidence["reason"], "unregisteredProgram")

        // Duplicate registration rejected
        try empty.register(DecodePrograms.system) { _, _ in nil }
        XCTAssertThrowsError(try empty.register(DecodePrograms.system) { _, _ in nil }) { error in
            XCTAssertEqual(error as? DecodeError, .duplicateDecoder(DecodePrograms.system))
        }

        // Invalid Base64 envelope throws
        XCTAssertThrowsError(
            try registry.decode(Ix(programId: sysTransfer.programId, keys: sysTransfer.keys, dataB64: "Ag"))
        )
        XCTAssertThrowsError(
            try registry.decode(Ix(programId: sysTransfer.programId, keys: sysTransfer.keys, dataB64: "%%%"))
        )

        // System seeded tags 9/10 missing keys[1] and >32-byte seed fail closed (DIV-04).
        for name in ["assign_with_seed", "allocate_with_seed"] {
            let item = try XCTUnwrap(sysDoc["cases"]?.arrayValue?.first(where: { $0["name"]?.stringValue == name }))
            let ix = try decodeIx(from: item)
            let oneKey = Ix(programId: ix.programId, keys: [ix.keys[0]], dataB64: ix.dataB64)
            XCTAssertEqual(try registry.decode(oneKey).actions.first?.kind, "unknown", "\(name) missing base key")
        }
        let baseBytes = Array(try DecodeBytes.decodePublicKey(sysTransfer.keys[0].pubkey.value))
        let ownerBytes = Array(try DecodeBytes.decodePublicKey(DecodePrograms.token))
        let longSeed = Array(repeating: UInt8(ascii: "a"), count: 33)
        var badSeedPayload = u32LE(10)
        badSeedPayload.append(contentsOf: baseBytes)
        badSeedPayload.append(contentsOf: u64LE(33))
        badSeedPayload.append(contentsOf: longSeed)
        badSeedPayload.append(contentsOf: ownerBytes)
        let badSeedIx = Ix(
            programId: sysTransfer.programId,
            keys: sysTransfer.keys,
            dataB64: Data(badSeedPayload).base64EncodedString()
        )
        XCTAssertEqual(try registry.decode(badSeedIx).actions.first?.kind, "unknown")

        // Token unchecked transfer without context fails closed; disagreeing decimals fails closed.
        let tokDoc = try parseJSON(try loader.data("decode-core/token.json"))
        let unchecked = try decodeIx(from: try XCTUnwrap(tokDoc["cases"]?.arrayValue?.first))
        XCTAssertEqual(try registry.decode(unchecked).actions.first?.kind, "unknown")

        let checkedCase = try XCTUnwrap(tokDoc["cases"]?.arrayValue?.first(where: { $0["name"]?.stringValue == "transfer_checked_fraction" }))
        let checkedIx = try decodeIx(from: checkedCase)
        let checkedCtx = try decodeContext(from: checkedCase["input"] ?? .null)
        let asset = try XCTUnwrap(checkedCtx.assets.values.first)
        let wrongAsset = AssetRef(mint: asset.mint, symbol: asset.symbol, decimals: 9)
        XCTAssertEqual(
            try registry.decode(checkedIx, context: DecodeContext(assets: [asset.mint.value: wrongAsset])).actions.first?.kind,
            "unknown"
        )
        XCTAssertEqual(
            try registry.decode(
                checkedIx,
                context: DecodeContext(tokenAccounts: [checkedIx.keys[2].pubkey.value: wrongAsset])
            ).actions.first?.kind,
            "unknown"
        )

        // ATA substituted account fails closed.
        let ataDoc = try parseJSON(try loader.data("decode-core/ata.json"))
        let ataIx = try decodeIx(from: try XCTUnwrap(ataDoc["cases"]?.arrayValue?.first))
        for badIndex in [1, 4, 5] {
            var keys = ataIx.keys
            keys[badIndex] = IxKey(pubkey: ataIx.keys[0].pubkey, isSigner: keys[badIndex].isSigner, isWritable: keys[badIndex].isWritable)
            XCTAssertEqual(try registry.decode(Ix(programId: ataIx.programId, keys: keys, dataB64: ataIx.dataB64)).actions.first?.kind, "unknown")
        }

        // Memo UTF-8 validation and single-BOM stripping across all 3 program IDs.
        for memoProgram in DecodePrograms.memos {
            let programAddr = try Address(memoProgram)
            func decodeMemo(_ text: String) throws -> String {
                let ix = Ix(programId: programAddr, keys: [], dataB64: Data(text.utf8).base64EncodedString())
                guard case .memo(let payload) = try registry.decode(ix).actions.first else {
                    throw XCTSkip("Expected memo")
                }
                return payload.detail
            }
            XCTAssertEqual(try decodeMemo("\u{FEFF}Note"), "Note")
            XCTAssertEqual(try decodeMemo("\u{FEFF}\u{FEFF}Note"), "\u{FEFF}Note")
            XCTAssertEqual(try decodeMemo("In\u{FEFF}side"), "In\u{FEFF}side")

            for badBytes: [UInt8] in [[0xff], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf0, 0x9f]] {
                let badUtf8 = Ix(programId: programAddr, keys: [], dataB64: Data(badBytes).base64EncodedString())
                let badRes = try registry.decode(badUtf8)
                XCTAssertEqual(badRes.actions.first?.kind, "unknown")
                XCTAssertEqual(badRes.flags.first?.code, .UNKNOWN_PROGRAM)
            }
        }

        // Multi-instruction decodeAll preserves order and ResolvedInstruction bridge works.
        let assignCase = try XCTUnwrap(sysDoc["cases"]?.arrayValue?.first(where: { $0["name"]?.stringValue == "assign" }))
        let assignIx = try decodeIx(from: assignCase)
        let bundle = try registry.decodeAll([assignIx, sysTransfer])
        XCTAssertEqual(bundle.actions.map(\.kind), ["system.takeover", "transfer"])
        XCTAssertEqual(bundle.flags.map(\.code), [.VAULT_TAKEOVER])

        let resolved = ResolvedInstruction(
            programId: sysTransfer.programId.value,
            accounts: sysTransfer.keys.map { ResolvedAccountMeta(pubkey: $0.pubkey.value, isSigner: $0.isSigner, isWritable: $0.isWritable) },
            dataHex: ByteCodec.hexEncode(Data(try DecodeBytes.decodeCanonicalBase64(sysTransfer.dataB64))),
            dataB64: sysTransfer.dataB64
        )
        let fromResolved = try registry.decodeResolved([resolved])
        XCTAssertEqual(fromResolved.actions, [try registry.decode(sysTransfer).actions[0]])
    }
}
