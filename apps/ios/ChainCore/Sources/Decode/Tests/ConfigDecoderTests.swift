import ChainCore
import ChainCoreTestSupport
import Foundation
import XCTest

final class ConfigDecoderTests: XCTestCase {
    private func repositoryRoot() throws -> URL {
        let loader = try VectorLoader()
        return loader.vectorRoot
            .deletingLastPathComponent() // out
            .deletingLastPathComponent() // vectors
            .deletingLastPathComponent() // packages
    }

    private func loadSnapshotFixture() throws -> SquadronSnapshot {
        let root = try repositoryRoot()
        let url = root.appendingPathComponent("packages/contracts/fixtures/core/snapshot.json")
        return try ContractJson.decode(SquadronSnapshot.self, shape: "SquadronSnapshot", from: try Data(contentsOf: url))
    }

    func testRentCollectionChangesNeverInventARecipientWhenDisabled() throws {
        let snapshot = try loadSnapshotFixture()
        let first = try Address("2fu4CGgszkPmCjSwUV65ENASxjXS5y2okf5S4Fy9SKSM")
        let second = try Address("4N3P7rriDd8okPK1t2FKS2JDU5oDt6RrFbxv7m6iCx4v")
        let changes: [Address?] = [nil, first, second, nil]
        let actions = try ConfigDecoder.describeConfigActions(
            changes.map { .setRentCollector(ConfigActionSetRentCollector(newRentCollector: $0)) }, snapshot: snapshot
        )
        XCTAssertEqual(actions[0].after, "Rent collection disabled")
        XCTAssertEqual(actions[1].before, "Rent collection disabled")
        XCTAssertEqual(actions[1].after, first.value)
        XCTAssertEqual(actions[2].before, first.value)
        XCTAssertEqual(actions[2].after, second.value)
        XCTAssertEqual(actions[3].before, second.value)
        XCTAssertEqual(actions[3].after, "Rent collection disabled")
        let wording = WordingRenderer()
        let titles = try actions.dropFirst().map { try wording.describe(.config($0)).title }
        XCTAssertEqual(titles, ["Enable rent collection", "Change the rent collector", "Disable rent collection"])
        let rendered = try wording.describe(.config(actions[3]))
        XCTAssertTrue(rendered.lines.contains { $0.contains("Rent collection disabled") })
        XCTAssertFalse(rendered.lines.contains { $0.contains("creator") })
    }

    func testSequentialConfigActionsAndAgentCreatorFlag() throws {
        let snapshot = try loadSnapshotFixture()
        let newMemberKey = try Address("2fu4CGgszkPmCjSwUV65ENASxjXS5y2okf5S4Fy9SKSM")
        let extraKey = try Address("4N3P7rriDd8okPK1t2FKS2JDU5oDt6RrFbxv7m6iCx4v")
        let usdcMint = try AssetMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
        let usdcRef = AssetRef(mint: usdcMint, symbol: "USDC", decimals: 6)

        let actions: [ConfigAction] = [
            .addMember(ConfigActionAddMember(newMember: MemberPermissions(key: newMemberKey, initiate: true, vote: false, execute: false))),
            .setTimeLock(ConfigActionSetTimeLock(newTimeLock: 900)),
            .setRentCollector(ConfigActionSetRentCollector(newRentCollector: extraKey)),
            .addSpendingLimit(
                ConfigActionAddSpendingLimit(
                    createKey: extraKey,
                    vaultIndex: 0,
                    mint: usdcMint,
                    amount: try U64("5000000"),
                    period: .day,
                    members: [newMemberKey],
                    destinations: []
                )
            ),
            .changeThreshold(ConfigActionChangeThreshold(newThreshold: 2)),
            .removeMember(ConfigActionRemoveMember(oldMember: newMemberKey)),
            .removeSpendingLimit(ConfigActionRemoveSpendingLimit(spendingLimit: extraKey)),
        ]

        let decoded = try ConfigDecoder.describeConfigActions(
            actions,
            snapshot: snapshot,
            context: ConfigContext(assets: [usdcMint.value: usdcRef])
        )
        XCTAssertEqual(decoded.count, 7)
        XCTAssertEqual(decoded[0].op, .addMember)
        XCTAssertTrue(decoded[0].after.contains("5 members; \(newMemberKey.value) with Initiate only"))
        XCTAssertEqual(decoded[1].after, "15 minutes")
        XCTAssertEqual(decoded[2].after, extraKey.value)
        XCTAssertTrue(decoded[3].after.contains("5 USDC per day from vault 0"))
        XCTAssertEqual(decoded[4].op, .changeThreshold)
        XCTAssertTrue(decoded[5].after.contains("1 spending limit still names this key"))
        XCTAssertTrue(decoded[6].after.contains("No change:"))

        // Validate every emitted action against the contract schema.
        let asActions = decoded.map { DecodedAction.config($0) }
        try ContractJson.validate(shape: "DecodedAction[]", value: try ContractJson.encodeToValue(asActions))

        // Initiate-only member raises AGENT_CONFIG_PROPOSAL; voting member does not.
        let agentMember = Member(key: newMemberKey, initiate: true, vote: false, execute: false, label: "Ops agent", kind: .agent)
        let augmented = SquadronSnapshot(
            multisig: snapshot.multisig,
            createKey: snapshot.createKey,
            configAuthority: snapshot.configAuthority,
            threshold: snapshot.threshold,
            timeLockSec: snapshot.timeLockSec,
            transactionIndex: snapshot.transactionIndex,
            staleTransactionIndex: snapshot.staleTransactionIndex,
            rentCollector: snapshot.rentCollector,
            members: snapshot.members + [agentMember],
            vaults: snapshot.vaults,
            spendingLimits: snapshot.spendingLimits,
            slot: snapshot.slot
        )
        let agentProposal = try ConfigDecoder.decodeConfigProposal(
            ConfigProposalInput(creator: newMemberKey, actions: [actions[1]], snapshot: augmented)
        )
        XCTAssertEqual(agentProposal.flags.map(\.code), [.AGENT_CONFIG_PROPOSAL])
        XCTAssertEqual(agentProposal.flags[0].evidence["permissions"], "Initiate only")
        XCTAssertEqual(agentProposal.flags[0].evidence["memberKind"], "agent")
        XCTAssertEqual(agentProposal.flags[0].evidence["label"], "Ops agent")
        try ContractJson.validate(shape: "RiskFlag", value: try ContractJson.encodeToValue(agentProposal.flags[0]))

        let voter = try XCTUnwrap(snapshot.members.first(where: \.vote))
        let humanProposal = try ConfigDecoder.decodeConfigProposal(
            ConfigProposalInput(creator: voter.key, actions: [actions[1]], snapshot: augmented)
        )
        XCTAssertTrue(humanProposal.flags.isEmpty)
    }

    func testConfigActionFromChainRejectsOutOfRangeMaskAndPeriod() throws {
        let memberKey = "4N3P7rriDd8okPK1t2FKS2JDU5oDt6RrFbxv7m6iCx4v"
        XCTAssertThrowsError(
            try ConfigDecoder.configActionFromChain(
                .addMember(newMember: StoredMember(key: memberKey, permissions: StoredPermissions(mask: 8)))
            )
        )
        XCTAssertThrowsError(
            try ConfigDecoder.configActionFromChain(
                .addSpendingLimit(
                    createKey: memberKey,
                    vaultIndex: 0,
                    mint: DecodePrograms.system,
                    amount: "100",
                    period: 4,
                    members: [memberKey],
                    destinations: []
                )
            )
        )

        // System program mint maps to native "SOL".
        let solLimit = try ConfigDecoder.configActionFromChain(
            .addSpendingLimit(
                createKey: memberKey,
                vaultIndex: 0,
                mint: DecodePrograms.system,
                amount: "1000000000",
                period: 1,
                members: [memberKey],
                destinations: []
            )
        )
        guard case .addSpendingLimit(let payload) = solLimit else {
            return XCTFail("Expected addSpendingLimit")
        }
        XCTAssertEqual(payload.mint.value, "SOL")
        XCTAssertEqual(payload.period, .day)
    }

    func testDecodeConfigTransactionVerifiesPdaAndMultisigBinding() throws {
        let loader = try VectorLoader()
        let accountsDoc = try JSONValue.parse(try loader.data("squads/accounts.json"))
        let configCase = try XCTUnwrap(
            accountsDoc["cases"]?.arrayValue?.first(where: { $0["name"]?.stringValue == "config_AddMember_0" })
        )
        let dataHex = try XCTUnwrap(configCase["input"]?["dataHex"]?.stringValue)
        let rawData = try ByteCodec.hexDecode(dataHex)
        guard case .configTransaction(let parsed) = try SquadsAccounts.decode(
            owner: SquadsPda.programId,
            data: rawData,
            expectedType: .configTransaction
        ) else {
            return XCTFail("Expected ConfigTransactionAccount")
        }

        let baseSnapshot = try loadSnapshotFixture()
        let multisigAddr = try Address(parsed.multisig)
        let matchingSnapshot = SquadronSnapshot(
            multisig: multisigAddr,
            createKey: baseSnapshot.createKey,
            configAuthority: baseSnapshot.configAuthority,
            threshold: baseSnapshot.threshold,
            timeLockSec: baseSnapshot.timeLockSec,
            transactionIndex: try U64(parsed.index),
            staleTransactionIndex: baseSnapshot.staleTransactionIndex,
            rentCollector: baseSnapshot.rentCollector,
            members: baseSnapshot.members,
            vaults: baseSnapshot.vaults,
            spendingLimits: baseSnapshot.spendingLimits,
            slot: baseSnapshot.slot
        )

        let derivedPda = try SquadsPda.transaction(multisig: parsed.multisig, index: parsed.index).address
        let accountInfo = AccountInfo(
            address: try Address(derivedPda),
            owner: try Address(SquadsPda.programId),
            lamports: try U64("1000000"),
            executable: false,
            dataB64: rawData.base64EncodedString(),
            slot: 100
        )

        let decoded = try ConfigDecoder.decodeConfigTransaction(accountInfo, snapshot: matchingSnapshot)
        XCTAssertEqual(decoded.index.value, parsed.index)
        XCTAssertEqual(decoded.creator.value, parsed.creator)
        XCTAssertEqual(decoded.actions.count, 1)
        XCTAssertEqual(decoded.actions[0].op, .addMember)

        // Mismatched PDA address fails closed.
        let wrongAddressInfo = AccountInfo(
            address: baseSnapshot.multisig,
            owner: accountInfo.owner,
            lamports: accountInfo.lamports,
            executable: false,
            dataB64: accountInfo.dataB64,
            slot: 100
        )
        XCTAssertThrowsError(try ConfigDecoder.decodeConfigTransaction(wrongAddressInfo, snapshot: matchingSnapshot))

        // Mismatched multisig snapshot fails closed.
        XCTAssertThrowsError(try ConfigDecoder.decodeConfigTransaction(accountInfo, snapshot: baseSnapshot))
    }
}
