import ChainCore
import Foundation
import XCTest

final class ContractModelsTests: XCTestCase {
    private func fixtureData(_ name: String) throws -> Data {
        let directory = try GeneratedFixtureTests.coreFixturesDirectory()
        return try Data(contentsOf: directory.appendingPathComponent(name))
    }

    func testExactDecimalsAndUnsignedAmountsStayLossless() throws {
        let decimal = "-9007199254740993.123456789000000001"
        let raw = "18446744073709551615"
        let exact = try ContractJson.decode(Exact.self, shape: "Exact", from: "\"\(decimal)\"")
        let amount = try ContractJson.decode(U64.self, shape: "U64", from: "\"\(raw)\"")
        XCTAssertEqual(exact.value, decimal)
        XCTAssertEqual(amount.value, raw)
        XCTAssertEqual(try ContractJson.encodeToValue(exact), .string(decimal))
        XCTAssertEqual(try ContractJson.encodeToValue(amount), .string(raw))
        for invalid in ["1.2", "\"1e3\"", "\"01.2\"", "null", "\"12.3\\n\""] {
            XCTAssertThrowsError(try ContractJson.decode(Exact.self, shape: "Exact", from: invalid), invalid)
        }
        XCTAssertThrowsError(try U64("-1"))
        XCTAssertThrowsError(try U64("123\n"))
        XCTAssertThrowsError(try Exact("NaN"))
        XCTAssertThrowsError(try Exact("1.2\n"))
        XCTAssertNil(Exact(rawValue: "01.2"))
        XCTAssertEqual(try Exact(decimal), Exact(rawValue: decimal))
    }

    func testNativeSolAndTokenMintsKeepTheirWireStrings() throws {
        let sol = try ContractJson.decode(AssetMint.self, shape: "AssetMint", from: "\"SOL\"")
        XCTAssertEqual(sol.value, "SOL")
        XCTAssertEqual(try ContractJson.encodeToValue(sol), .string("SOL"))
        XCTAssertThrowsError(try AssetMint("USD"))
        XCTAssertThrowsError(try AssetMint("SOL\n"))
    }

    func testRequiredNullableAndOptionalFieldsRemainDistinct() throws {
        let snapshotData = try fixtureData("snapshot.json")
        guard case .object(let sourceObject) = try JSONValue.parse(snapshotData) else {
            return XCTFail("Expected object in snapshot.json")
        }
        let decoded = try ContractJson.decode(SquadronSnapshot.self, shape: "SquadronSnapshot", from: snapshotData)
        XCTAssertNil(decoded.configAuthority)
        guard case .object(let encodedSnapshot) = try ContractJson.encodeToValue(decoded) else {
            return XCTFail("Expected encoded object")
        }
        XCTAssertEqual(encodedSnapshot["configAuthority"], .null)

        var missingConfigAuthority = sourceObject
        missingConfigAuthority.removeValue(forKey: "configAuthority")
        XCTAssertThrowsError(
            try ContractJson.decode(
                SquadronSnapshot.self,
                shape: "SquadronSnapshot",
                from: JSONValue.object(missingConfigAuthority).jsonData()
            )
        )
        XCTAssertThrowsError(
            try ContractJson.makeDecoder().decode(
                SquadronSnapshot.self,
                from: JSONValue.object(missingConfigAuthority).jsonData()
            )
        )

        let positionsData = try fixtureData("positions.json")
        guard case .array(let positionsArray) = try JSONValue.parse(positionsData),
              case .some(.object(let lastPosition)) = positionsArray.last else {
            return XCTFail("Expected position objects in positions.json")
        }
        let result = try ContractJson.decode(
            PerpPosition.self,
            shape: "PerpPosition",
            from: JSONValue.object(lastPosition).jsonData()
        )
        XCTAssertNil(result.pending)
        guard case .object(let encodedPosition) = try ContractJson.encodeToValue(result) else {
            return XCTFail("Expected encoded position object")
        }
        XCTAssertNil(encodedPosition["pending"])

        var nullPending = lastPosition
        nullPending["pending"] = .null
        XCTAssertThrowsError(
            try ContractJson.decode(
                PerpPosition.self,
                shape: "PerpPosition",
                from: JSONValue.object(nullPending).jsonData()
            )
        )
        XCTAssertThrowsError(
            try ContractJson.makeDecoder().decode(
                PerpPosition.self,
                from: JSONValue.object(nullPending).jsonData()
            )
        )
    }

    func testEveryDecodedActionKindInTheFixturesRoundTripsWithoutExtraDiscriminators() throws {
        let proposals = try ContractJson.decode([ProposalView].self, shape: "ProposalView[]", from: try fixtureData("proposals.json"))
        let actions = proposals.flatMap { $0.actions }
        XCTAssertEqual(
            Set(actions.map { $0.kind }),
            Set([
                "transfer", "swap", "perp.open", "perp.close", "perp.collateral", "perp.account",
                "config", "token.authority", "system.takeover", "account.create", "token.account.create",
                "compute.budget", "memo", "unknown"
            ])
        )
        for action in actions {
            let encoded = try ContractJson.encodeToValue(action)
            guard case .object(let dict) = encoded else {
                return XCTFail("Expected JSON object for DecodedAction")
            }
            XCTAssertNil(dict["type"])
            let roundTripped = try ContractJson.decode(DecodedAction.self, shape: "DecodedAction", from: encoded.jsonData())
            XCTAssertEqual(action, roundTripped)
        }
        XCTAssertThrowsError(
            try ContractJson.makeDecoder().decode(DecodedAction.self, from: Data(#"{"kind":"unregistered"}"#.utf8))
        )
    }

    func testDecodedActionV13HandlesBothDecodedActionAndPerpTradeAction() throws {
        let tradeText = """
        {
          "kind": "perp.trade",
          "venue": "percolator",
          "market": "SOL-PERP",
          "account": "Bfw9nxkU7LSYkPu4Gv3kHx1W7tiErRvif3tvt1GkdxhX",
          "direction": "sell",
          "maxSizeBase": "0.07",
          "limitPrice": "137.90",
          "mode": "netted",
          "counterparty": "Bv4ySC3Wh1PWGVGcSSzHnVcuaUK9BLA7AbH21mv1fa2F",
          "settle": "sync"
        }
        """
        let decodedTrade = try ContractJson.decode(DecodedActionV13.self, shape: "DecodedActionV13", from: tradeText)
        guard case .perpTradeAction(let trade) = decodedTrade else {
            return XCTFail("Expected .perpTradeAction")
        }
        XCTAssertEqual(trade.kind, "perp.trade")
        XCTAssertEqual(try JSONValue.parse(tradeText), try ContractJson.encodeToValue(decodedTrade))

        let memoText = #"{"kind":"memo","detail":"Treasury memo"}"#
        let decodedMemo = try ContractJson.decode(DecodedActionV13.self, shape: "DecodedActionV13", from: memoText)
        guard case .decodedAction(.memo(let memo)) = decodedMemo else {
            return XCTFail("Expected .decodedAction(.memo)")
        }
        XCTAssertEqual(memo.detail, "Treasury memo")
        XCTAssertEqual(try JSONValue.parse(memoText), try ContractJson.encodeToValue(decodedMemo))
    }

    func testSettlementMinimumConfigAndEnumVariantsUseTheirWireNames() throws {
        let settled = [
            #"{"state":"filled"}"#,
            #"{"state":"refundPending","request":"11111111111111111111111111111111"}"#,
            #"{"state":"pending","request":"11111111111111111111111111111111","expiresAt":1796385645000}"#,
            #"{"state":"refunded","reason":"Expired"}"#,
            #"{"state":"failed","code":"600","retryable":false}"#
        ]
        for text in settled {
            let decoded = try ContractJson.decode(Settlement.self, shape: "Settlement", from: text)
            XCTAssertEqual(try JSONValue.parse(text), try ContractJson.encodeToValue(decoded), text)
        }
        for text in [#"{"state":"known","usd":"1.00"}"#, #"{"state":"unknown"}"#] {
            let decoded = try ContractJson.decode(PerpMinimum.self, shape: "PerpMinimum", from: text)
            XCTAssertEqual(try JSONValue.parse(text), try ContractJson.encodeToValue(decoded), text)
        }
        let configText = #"{"op":"setRentCollector","newRentCollector":null}"#
        let config = try ContractJson.decode(ConfigAction.self, shape: "ConfigAction", from: configText)
        guard case .setRentCollector(let payload) = config else {
            return XCTFail("Expected .setRentCollector")
        }
        XCTAssertNil(payload.newRentCollector)
        XCTAssertEqual(try JSONValue.parse(configText), try ContractJson.encodeToValue(config))
        XCTAssertEqual(try ContractJson.encodeToValue(PreparedTxPurpose.proposalExecute), .string("proposal.execute"))
        XCTAssertEqual(try ContractJson.encodeToValue(HistoryRange.v30D), .string("30D"))
        XCTAssertThrowsError(try ContractJson.decode(Source.self, shape: "Source", from: "\"unregistered\""))
    }

    func testVerifiedReadRequiresExactlyTwoEndpointsAndSafeIntegralSlots() throws {
        let proposalsData = try fixtureData("proposals.json")
        guard case .array(let proposalsArray) = try JSONValue.parse(proposalsData),
              case .some(.object(let firstProposal)) = proposalsArray.first,
              case .some(.object(let readObject)) = firstProposal["read"] else {
            return XCTFail("Expected read object in proposals.json")
        }
        let badEndpointLists: [[JSONValue]] = [
            [],
            [.string("https://rpc.example")],
            [.string("https://rpc-a.example"), .string("https://rpc-b.example"), .string("https://rpc-c.example")]
        ]
        for endpoints in badEndpointLists {
            var mutated = readObject
            mutated["endpoints"] = .array(endpoints)
            XCTAssertThrowsError(
                try ContractJson.decode(
                    VerifiedRead.self,
                    shape: "VerifiedRead",
                    from: JSONValue.object(mutated).jsonData()
                )
            )
        }

        guard case .object(let snapshotObject) = try JSONValue.parse(try fixtureData("snapshot.json")) else {
            return XCTFail("Expected object in snapshot.json")
        }
        for badSlot in [JSONValue.number("-1"), .string("1"), .number("9007199254740992"), .number("1.5")] {
            var mutated = snapshotObject
            mutated["slot"] = badSlot
            XCTAssertThrowsError(
                try ContractJson.decode(
                    SquadronSnapshot.self,
                    shape: "SquadronSnapshot",
                    from: JSONValue.object(mutated).jsonData()
                )
            )
        }
    }

    func testOpenJsonRpcPayloadsPreserveJsonTypesAndNullIds() throws {
        let request = #"{"jsonrpc":"2.0","id":null,"method":"getAccountInfo","params":["11111111111111111111111111111111",{"commitment":"confirmed"}]}"#
        let intIdRequest = #"{"jsonrpc":"2.0","id":7,"method":"getSlot"}"#
        let response = #"{"jsonrpc":"2.0","id":"7","result":{"amount":"18446744073709551615","ok":true}}"#
        XCTAssertEqual(
            try JSONValue.parse(request),
            try ContractJson.encodeToValue(try ContractJson.decode(JsonRpcRequest.self, shape: "JsonRpcRequest", from: request))
        )
        XCTAssertEqual(
            try JSONValue.parse(intIdRequest),
            try ContractJson.encodeToValue(try ContractJson.decode(JsonRpcRequest.self, shape: "JsonRpcRequest", from: intIdRequest))
        )
        XCTAssertEqual(
            try JSONValue.parse(response),
            try ContractJson.encodeToValue(try ContractJson.decode(JsonRpcResponse.self, shape: "JsonRpcResponse", from: response))
        )
        for text in [
            #"{"jsonrpc":"2.0","id":null,"result":null}"#,
            #"{"jsonrpc":"2.0","id":null,"error":{"code":-1,"message":"Unavailable","data":null}}"#
        ] {
            let decoded = try ContractJson.decode(JsonRpcResponse.self, shape: "JsonRpcResponse", from: text)
            XCTAssertEqual(try JSONValue.parse(text), try ContractJson.encodeToValue(decoded), text)
        }
    }

    func testUriFormatValidationAndStrictJsonParsing() throws {
        let validOnboarding = #"{"txB64":"AQID","submitUrl":"https://api.example.com/submit"}"#
        let decoded = try ContractJson.decode(OnboardingBuild.self, shape: "OnboardingBuild", from: validOnboarding)
        XCTAssertEqual(decoded.submitUrl, "https://api.example.com/submit")

        for badUrl in ["/relative/path", "not a url", ""] {
            let payload = JSONValue.object(["txB64": .string("AQID"), "submitUrl": .string(badUrl)]).jsonData()
            XCTAssertThrowsError(
                try ContractJson.decode(OnboardingBuild.self, shape: "OnboardingBuild", from: payload),
                badUrl
            )
        }

        for malformed in ["", "01", "{,}", "{\"a\":1} trailing", "\"\u{0001}\"", "\"\\uD800\"", "\"\\uDC00\""] {
            XCTAssertThrowsError(try JSONValue.parse(malformed), malformed)
        }
        XCTAssertEqual(try JSONValue.parse("\"\\uD83D\\uDE00\""), .string("\u{1F600}"))
    }

    func testFixtureIndexAndUnknownFieldsFailClosed() throws {
        XCTAssertThrowsError(try CoreFixtureLoader(readText: { _ in "{}" }))
        let directory = try GeneratedFixtureTests.coreFixturesDirectory()
        let loader = try CoreFixtureLoader(directory: directory)
        XCTAssertEqual(CoreFixtureLoader.entries.count, 4)
        let loaded = try loader.loadAll()
        XCTAssertEqual(loaded.proposals.count, 8)
        XCTAssertEqual(loaded.positions.count, 3)
        XCTAssertEqual(loaded.findings.count, 6)
        XCTAssertEqual(loaded.snapshot.threshold, 2)

        guard case .object(var snapshotObject) = try JSONValue.parse(try fixtureData("snapshot.json")) else {
            return XCTFail("Expected object in snapshot.json")
        }
        snapshotObject["unexpected"] = .bool(true)
        XCTAssertThrowsError(
            try ContractJson.decode(
                SquadronSnapshot.self,
                shape: "SquadronSnapshot",
                from: JSONValue.object(snapshotObject).jsonData()
            )
        )
    }
}
