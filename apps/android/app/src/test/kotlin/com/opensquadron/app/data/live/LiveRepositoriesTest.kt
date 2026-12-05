package com.opensquadron.app.data.live

import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.net.URI
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.coroutines.cancellation.CancellationException
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredInstruction
import opensquadron.chaincore.accounts.StoredMessage
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.DecodedActionComputeBudget
import opensquadron.chaincore.model.DecodedActionMemo
import opensquadron.chaincore.model.DecodedActionPerpCollateral
import opensquadron.chaincore.model.DecodedActionPerpCollateralDirection
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionSwap
import opensquadron.chaincore.model.DecodedActionTokenAccountCreate
import opensquadron.chaincore.model.DecodedActionTokenAuthority
import opensquadron.chaincore.model.DecodedActionTokenAuthorityOp
import opensquadron.chaincore.model.DecodedActionTransfer
import opensquadron.chaincore.model.DecodedActionUnknown
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.Finding
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.IxKey
import opensquadron.chaincore.model.MemberKind
import opensquadron.chaincore.model.PerpPosition
import opensquadron.chaincore.model.ProposalStatus
import opensquadron.chaincore.model.ProposalViewKind
import opensquadron.chaincore.model.ReadingExact
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.RiskReport
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.Source
import opensquadron.chaincore.model.SpendingLimitPeriod
import opensquadron.chaincore.model.SquadronListItem
import opensquadron.chaincore.model.SquadronOverview
import opensquadron.chaincore.model.U64
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.LookupTables
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.tx.create.MessageCodec
import com.opensquadron.app.data.api.RepositoryResult
import org.junit.After
import org.junit.Before
import org.junit.Test

class LiveRepositoriesTest {
    private val rpcPrimaryServer = MockWebServer()
    private val rpcSecondaryServer = MockWebServer()
    private val apiServer = MockWebServer()

    private val primaryRpcUrl = "https://rpc.alpha.example/rpc"
    private val secondaryRpcUrl = "https://rpc.beta.test/rpc"
    private val httpRpc = HttpRpcTransport(connectTimeoutMs = 2000, readTimeoutMs = 2000)
    private val httpServer = HttpServerApiTransport(connectTimeoutMs = 2000, readTimeoutMs = 2000)

    private val rpcTransport = RpcTransport { endpoint, body ->
        val server = if (endpoint.host == "rpc.alpha.example") rpcPrimaryServer else rpcSecondaryServer
        httpRpc.post(URI(server.url("/rpc").toString()), body)
    }

    private val repoRoot: Path = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")))
    private val accountCases: Map<String, JsonObject> by lazy {
        val doc = Json.parseToJsonElement(
            readUtf8(repoRoot.resolve("packages/vectors/out/squads/accounts.json")),
        ).jsonObject
        doc.getValue("cases").jsonArray.associate { element ->
            val obj = element.jsonObject
            obj.getValue("name").jsonPrimitive.content to obj
        }
    }
    private val messageCases: Map<String, JsonObject> by lazy {
        val doc = Json.parseToJsonElement(
            readUtf8(repoRoot.resolve("packages/vectors/out/squads/message.json")),
        ).jsonObject
        doc.getValue("cases").jsonArray.associate { element ->
            val obj = element.jsonObject
            obj.getValue("name").jsonPrimitive.content to obj
        }
    }

    private val vectorMultisig = Address("AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4")
    private val vectorIndex = U64("9007199254740993")
    private val vectorVault0 = Address("2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE")
    private val vectorRecipient = Address("Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A")
    private val vectorMember1 = Address("4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB")
    private val vectorMember2 = Address("HagoJu8inM3Wyxfti6bHDyNqVMo28L2Y3JWHgGTmJdJz")
    private val vectorSpendingLimitPda = Address("6o236GfdaRQC5U4nTv4zYaVhFZyjyiAGoM4fSNTDQyq6")
    private val vectorProposalPda = Address(SquadsLivePda.proposal(vectorMultisig.value, vectorIndex.value))
    private val vectorTxPda = Address(SquadsLivePda.transaction(vectorMultisig.value, vectorIndex.value))

    private var primaryRpcHandler: (JsonObject) -> JsonObject = { rpcResult(it, contextual(JsonNull)) }
    private var secondaryRpcHandler: (JsonObject) -> JsonObject = { rpcResult(it, contextual(JsonNull)) }
    private var apiHandler: (RecordedRequest) -> MockResponse = { MockResponse().setResponseCode(404) }

    @Before
    fun startServers() {
        rpcPrimaryServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = Json.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                return MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setBody(primaryRpcHandler(body).toString())
            }
        }
        rpcSecondaryServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val body = Json.parseToJsonElement(request.body.clone().readUtf8()).jsonObject
                return MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setBody(secondaryRpcHandler(body).toString())
            }
        }
        apiServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = apiHandler(request)
        }
        rpcPrimaryServer.start()
        rpcSecondaryServer.start()
        apiServer.start()
    }

    @After
    fun stopServers() {
        rpcPrimaryServer.shutdown()
        rpcSecondaryServer.shutdown()
        apiServer.shutdown()
    }

    @Test
    fun squadronSnapshotLoadsVerifiedMultisigAndSpendingLimits() = runTest {
        val multisigBytes = vectorBytes("multisig_rent_some")
        val limitBytes = vectorBytes("spending_limit_0")
        val accounts = mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorSpendingLimitPda.value to rpcAccount(limitBytes, SquadsAccounts.PROGRAM_ID),
        )
        val gpaEntries = mapOf(
            vectorMultisig.value to listOf(vectorSpendingLimitPda.value to accounts.getValue(vectorSpendingLimitPda.value)),
        )
        configureChainState(primary = accounts, secondary = accounts, spendingLimitGpa = gpaEntries)

        val live = liveRepositories(
            agentKeys = setOf(vectorMember2),
            memberLabels = mapOf(vectorMember1 to "Treasurer"),
        )
        val snapshot = live.squadrons.snapshot(vectorMultisig).requireSuccess()

        assertEquals(vectorMultisig, snapshot.multisig)
        assertEquals(Address("5upfBsjs9B1G8kg8NGgohnFBBE8q57ANFrVqeALV6fup"), snapshot.createKey)
        assertEquals(Address("ZNyzDNdvSQJP6PfdzSDquvbX9EgW4QigWm1Qn5W6cTe"), snapshot.configAuthority)
        assertEquals(2L, snapshot.threshold)
        assertEquals(3600L, snapshot.timeLockSec)
        assertEquals(vectorIndex, snapshot.transactionIndex)
        assertEquals(U64("1"), snapshot.staleTransactionIndex)
        assertEquals(Address("C77F3mvcGp5Lriu7Lx9byrvimdB64iAveTPoqgJQjQ7B"), snapshot.rentCollector)
        assertEquals(2, snapshot.members.size)
        assertEquals("Treasurer", snapshot.members[0].label)
        assertEquals(MemberKind.V_human, snapshot.members[0].kind)
        assertEquals(MemberKind.V_agent, snapshot.members[1].kind)
        assertEquals(listOf(0L, 255L), snapshot.vaults.map { it.index })
        assertEquals(vectorVault0, snapshot.vaults.first().address)
        val limit = snapshot.spendingLimits.single()
        assertEquals(vectorSpendingLimitPda, limit.address)
        assertEquals(255L, limit.vaultIndex)
        assertEquals(U64("18446744073709551615"), limit.amount)
        assertEquals(U64("9007199254740993"), limit.remaining)
        assertEquals(SpendingLimitPeriod.V_oneTime, limit.period)
        assertTrue(rpcPrimaryServer.requestCount >= 2)
        assertTrue(rpcSecondaryServer.requestCount >= 2)

        val stranger = Address(Base58.encode(ByteArray(32) { 42 }))
        assertIs<RepositoryResult.NotFound>(live.squadrons.snapshot(stranger))

        // Disagreement on the Multisig account yields EndpointMismatch.
        val alteredMultisig = multisigBytes.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 1).toByte() }
        configureChainState(
            primary = accounts,
            secondary = accounts + (vectorMultisig.value to rpcAccount(alteredMultisig, SquadsAccounts.PROGRAM_ID)),
            spendingLimitGpa = gpaEntries,
        )
        val mismatch = assertIs<RepositoryResult.EndpointMismatch>(live.squadrons.snapshot(vectorMultisig))
        assertFalse(mismatch.read.match)
    }

    @Test
    fun proposalGetDecodesVerifiedVaultTransactionNatively() = runTest {
        val accounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_approved"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(vectorBytes("vault_transaction_transfer_no_lookup"), SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(primary = accounts, secondary = accounts)

        val live = liveRepositories()
        val view = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()

        assertEquals(vectorMultisig, view.multisig)
        assertEquals(vectorIndex, view.index)
        assertEquals(ProposalViewKind.V_vault, view.kind)
        assertEquals(ProposalStatus.V_approved, view.status)
        assertFalse(view.stale)
        assertEquals(1_700_000_002_000L, view.statusAt)
        assertEquals(1_700_003_602_000L, view.executableAt)
        assertEquals(2L, view.threshold)
        assertEquals(1L, view.rejectCutoff)
        assertEquals(listOf(vectorMember1, vectorMember2), view.approved)
        assertEquals(vectorMember1, view.creator)
        assertEquals(0L, view.vaultIndex)
        assertEquals(vectorProposalPda, view.pdas.proposal)
        assertEquals(vectorTxPda, view.pdas.transaction)
        val transfer = assertIs<DecodedActionTransfer>(view.actions.single())
        assertEquals(AssetMint("SOL"), transfer.asset.mint)
        assertEquals(vectorVault0, transfer.from)
        assertEquals(vectorRecipient, transfer.to)
        assertEquals(Exact("9007199.254740993"), transfer.amount)
        assertTrue(view.read.match)
        assertEquals(listOf(primaryRpcUrl, secondaryRpcUrl), view.read.endpoints)
        assertEquals(listOf(vectorMultisig, vectorProposalPda, vectorTxPda), view.read.accounts.map { it.address })
        val innerB64 = assertNotNull(view.innerMessageB64)
        assertEquals(1, StoredMessages.parse(Base64.getDecoder().decode(innerB64), StoredMessages.Encoding.COMPACT).instructions.size)
        assertEquals(1, rpcPrimaryServer.requestCount)
        assertEquals(1, rpcSecondaryServer.requestCount)
    }

    @Test
    fun alteredVaultTransactionFromOneEndpointYieldsEndpointMismatch() = runTest {
        val multisigBytes = vectorBytes("multisig_rent_some")
        val proposalBytes = vectorBytes("proposal_approved")
        val vaultTxBytes = vectorBytes("vault_transaction_transfer_no_lookup")
        val tamperedVaultTx = vaultTxBytes.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 0x01).toByte() }

        val primaryAccounts = mapOf(
            vectorMultisig.value to rpcAccount(multisigBytes, SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(proposalBytes, SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(vaultTxBytes, SquadsAccounts.PROGRAM_ID),
        )
        val secondaryAccounts = primaryAccounts + (vectorTxPda.value to rpcAccount(tamperedVaultTx, SquadsAccounts.PROGRAM_ID))
        val proposalGpa = mapOf(
            vectorMultisig.value to listOf(vectorProposalPda.value to primaryAccounts.getValue(vectorProposalPda.value)),
        )
        configureChainState(primary = primaryAccounts, secondary = secondaryAccounts, proposalGpa = proposalGpa)

        val live = liveRepositories(squadrons = listOf(vectorMultisig))

        val getMismatch = assertIs<RepositoryResult.EndpointMismatch>(live.proposals.get(vectorMultisig, vectorIndex))
        assertFalse(getMismatch.read.match)
        assertEquals(listOf(primaryRpcUrl, secondaryRpcUrl), getMismatch.read.endpoints)
        assertTrue(getMismatch.read.accounts.any { it.address == vectorTxPda })

        val listMismatch = assertIs<RepositoryResult.EndpointMismatch>(live.proposals.list(vectorMultisig))
        assertFalse(listMismatch.read.match)
        assertTrue(listMismatch.read.accounts.any { it.address == vectorTxPda })

        val squadronListMismatch = assertIs<RepositoryResult.EndpointMismatch>(live.squadrons.list())
        assertFalse(squadronListMismatch.read.match)
    }

    @Test
    fun lookupTablesTokenMetadataAndConfigAgentFlagsUseVerifiedChainReads() = runTest {
        val lookupCase = messageCases.getValue("one_lookup_program_loaded")
        val lookupTableJson = lookupCase.getValue("input").jsonObject.getValue("lookupTables").jsonArray.single().jsonObject
        val lookupAddress = lookupTableJson.getValue("key").jsonPrimitive.content
        val lookupAddresses = lookupTableJson.getValue("addresses").jsonArray.map { it.jsonPrimitive.content }
        val lookupBytes = encodeLookupTable(lookupAddresses)

        val accountsWithLookup = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_active"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(vectorBytes("vault_transaction_one_lookup_program_loaded"), SquadsAccounts.PROGRAM_ID),
            lookupAddress to rpcAccount(lookupBytes, LookupTables.PROGRAM_ID),
        )
        configureChainState(primary = accountsWithLookup, secondary = accountsWithLookup)
        val live = liveRepositories()
        val withLookup = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()
        val unknown = assertIs<DecodedActionUnknown>(withLookup.actions.single())
        assertEquals(Address("Mp5NFK1DvvgQb2ceeNrafHnxGmL5Ez21QNPNB8TmfTT"), unknown.programId)
        assertTrue(withLookup.flags.any { it.code == RiskCode.V_UNKNOWN_PROGRAM })
        assertTrue(withLookup.read.accounts.any { it.address.value == lookupAddress })

        // Altered lookup table from one endpoint also yields EndpointMismatch.
        val alteredLookup = lookupBytes.copyOf().also { it[56] = (it[56].toInt() xor 1).toByte() }
        configureChainState(
            primary = accountsWithLookup,
            secondary = accountsWithLookup + (lookupAddress to rpcAccount(alteredLookup, LookupTables.PROGRAM_ID)),
        )
        assertIs<RepositoryResult.EndpointMismatch>(live.proposals.get(vectorMultisig, vectorIndex))

        // Verified SPL Token Transfer resolves token account -> mint -> decimals from both endpoints.
        val tokenMint = Address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
        val sourceAta = Address(Base58.encode(ByteArray(32) { 11 }))
        val destAta = Address(Base58.encode(ByteArray(32) { 12 }))
        val tokenTxMessage = StoredMessage(
            numSigners = 1,
            numWritableSigners = 1,
            numWritableNonSigners = 2,
            accountKeys = listOf(vectorVault0.value, sourceAta.value, destAta.value, Programs.TOKEN),
            instructions = listOf(
                StoredInstruction(
                    programIdIndex = 3,
                    accountIndexes = listOf(1, 2, 0),
                    data = (byteArrayOf(3) + leU64(12_500_000L)).map { it.toInt() and 0xff },
                ),
            ),
            addressTableLookups = emptyList(),
        )
        val tokenVaultTxBytes = encodeVaultTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember1.value,
            index = vectorIndex.value,
            vaultIndex = 0,
            message = tokenTxMessage,
        )
        val tokenAccounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_active"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(tokenVaultTxBytes, SquadsAccounts.PROGRAM_ID),
            sourceAta.value to rpcAccount(encodeSplTokenAccount(tokenMint.value, vectorVault0.value), Programs.TOKEN),
            destAta.value to rpcAccount(encodeSplTokenAccount(tokenMint.value, vectorRecipient.value), Programs.TOKEN),
            tokenMint.value to rpcAccount(encodeSplMint(decimals = 6), Programs.TOKEN),
        )
        configureChainState(primary = tokenAccounts, secondary = tokenAccounts)
        val tokenProposal = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()
        val tokenTransfer = assertIs<DecodedActionTransfer>(tokenProposal.actions.single())
        assertEquals(AssetMint(tokenMint.value), tokenTransfer.asset.mint)
        assertEquals(6L, tokenTransfer.asset.decimals)
        assertEquals(Exact("12.5"), tokenTransfer.amount)

        // Initiate-only agent creating a ConfigTransaction raises AGENT_CONFIG_PROPOSAL.
        val createKey = Base58.encode(ByteArray(32) { 21 })
        val customMultisig = Address(SquadsLivePda.multisig(createKey))
        val voter1 = Base58.encode(ByteArray(32) { 22 })
        val voter2 = Base58.encode(ByteArray(32) { 23 })
        val agentKey = Base58.encode(ByteArray(32) { 24 })
        val customProposalPda = SquadsLivePda.proposal(customMultisig.value, "1")
        val customTxPda = SquadsLivePda.transaction(customMultisig.value, "1")
        val configAccounts = mapOf(
            customMultisig.value to rpcAccount(
                encodeMultisig(
                    createKey = createKey,
                    threshold = 2,
                    timeLock = 600,
                    transactionIndex = 1,
                    members = listOf(voter1 to 7, voter2 to 7, agentKey to 1),
                ),
                SquadsAccounts.PROGRAM_ID,
            ),
            customProposalPda to rpcAccount(encodeProposal(customMultisig.value, 1, 1_700_000_000L), SquadsAccounts.PROGRAM_ID),
            customTxPda to rpcAccount(encodeConfigChangeThreshold(customMultisig.value, agentKey, 1, 1), SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(primary = configAccounts, secondary = configAccounts)
        val configProposal = live.proposals.get(customMultisig, U64("1")).requireSuccess()
        assertEquals(ProposalViewKind.V_config, configProposal.kind)
        assertTrue(configProposal.flags.any { it.code == RiskCode.V_AGENT_CONFIG_PROPOSAL })
    }

    @Test
    fun proposalListFallsBackToBoundedIndexWalkWhenGpaIsDisabled() = runTest {
        val accounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_approved"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(vectorBytes("vault_transaction_transfer_no_lookup"), SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(primary = accounts, secondary = accounts, disableProposalGpa = true)

        val live = liveRepositories(maxScan = 5)
        val list = live.proposals.list(vectorMultisig).requireSuccess()
        assertEquals(1, list.size)
        assertEquals(vectorIndex, list.single().index)
        assertIs<DecodedActionTransfer>(list.single().actions.single())
    }

    @Test
    fun squadronOverviewBalancesListAndRpcOnlyModeWorkAcrossRepositories() = runTest {
        val overviewText = readUtf8(
            repoRoot.resolve("apps/android/app/src/debug/assets/fixtures/android/overview.json"),
        )
        val findingsText = readUtf8(repoRoot.resolve("packages/contracts/fixtures/core/findings.json"))
        val fixtureOverview = ContractJson.decode<SquadronOverview>("SquadronOverview", overviewText)
        val fixtureMultisig = fixtureOverview.snapshot.multisig

        val chainAccounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_approved"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(vectorBytes("vault_transaction_transfer_no_lookup"), SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(
            primary = chainAccounts,
            secondary = chainAccounts,
            proposalGpa = mapOf(vectorMultisig.value to listOf(vectorProposalPda.value to chainAccounts.getValue(vectorProposalPda.value))),
        )
        apiHandler = { request ->
            when (request.path) {
                "/v1/squadrons/${fixtureMultisig.value}/overview" -> jsonOk(overviewText)
                "/v1/squadrons/${vectorMultisig.value}/overview" -> MockResponse().setResponseCode(503)
                "/v1/squadrons/${vectorMultisig.value}/health" -> jsonOk(findingsText)
                else -> MockResponse().setResponseCode(404)
            }
        }

        val live = liveRepositories(
            squadrons = listOf(vectorMultisig),
            squadronNames = mapOf(vectorMultisig to "Treasury"),
        )
        val overview = live.squadrons.overview(fixtureMultisig).requireSuccess()
        assertEquals(Exact("16587.429"), overview.navUsd)
        assertEquals(5, live.squadrons.balances(fixtureMultisig).requireSuccess().size)
        assertEquals(3, live.squadrons.balances(fixtureMultisig, vaultIndex = 0).requireSuccess().size)
        assertIs<RepositoryResult.NotFound>(live.squadrons.balances(fixtureMultisig, vaultIndex = 99))

        val rows = live.squadrons.list().requireSuccess()
        assertEquals(1, rows.size)
        assertEquals("Treasury", rows.single().name)
        assertEquals(2L, rows.single().threshold)
        assertEquals(2L, rows.single().memberCount)
        assertEquals(1L, rows.single().pendingCount)
        assertNull(rows.single().navUsd)
        assertEquals("danger", rows.single().health.value)
        assertEquals(1, live.squadrons.list(member = vectorMember1).requireSuccess().size)
        assertEquals(emptyList<SquadronListItem>(), live.squadrons.list(member = Address(Base58.encode(ByteArray(32) { 99 }))).requireSuccess())

        // RPC-only configuration (no server URL): chain reads work, server models report Unavailable.
        val rpcOnly = liveRepositories(serverBaseUrl = null, squadrons = listOf(vectorMultisig))
        assertEquals(vectorMultisig, rpcOnly.squadrons.snapshot(vectorMultisig).requireSuccess().multisig)
        assertEquals(1, rpcOnly.squadrons.list().requireSuccess().size)
        assertEquals(1, rpcOnly.proposals.list(vectorMultisig).requireSuccess().size)
        assertIs<RepositoryResult.Unavailable>(rpcOnly.squadrons.overview(vectorMultisig))
        assertIs<RepositoryResult.Unavailable>(rpcOnly.positions.list(vectorMultisig))
        assertIs<RepositoryResult.Unavailable>(rpcOnly.risk.report(vectorMultisig))
        assertIs<RepositoryResult.Unavailable>(rpcOnly.risk.health(vectorMultisig))
        assertIs<RepositoryResult.Unavailable>(rpcOnly.proposals.intel(vectorMultisig, vectorIndex))
        assertIs<RepositoryResult.Unavailable>(rpcOnly.market.prices(listOf(AssetMint("SOL"))))
    }

    @Test
    fun intelPositionsRiskAndMarketRepositoriesValidateServerContracts() = runTest {
        val positionsText = readUtf8(repoRoot.resolve("packages/contracts/fixtures/core/positions.json"))
        val findingsText = readUtf8(repoRoot.resolve("packages/contracts/fixtures/core/findings.json"))
        val riskText = readUtf8(
            repoRoot.resolve("apps/android/app/src/debug/assets/fixtures/android/risk.json"),
        )
        val pricesText = readUtf8(
            repoRoot.resolve("apps/android/app/src/debug/assets/fixtures/android/prices.json"),
        )
        val usdc = AssetMint("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
        val sol = AssetMint("SOL")
        val missingMint = AssetMint(Base58.encode(ByteArray(32) { 77 }))

        apiHandler = { request ->
            when (request.path) {
                "/v1/squadrons/${vectorMultisig.value}/positions" -> jsonOk(positionsText)
                "/v1/squadrons/${vectorMultisig.value}/risk?monthlySpendUsd=5000" -> jsonOk(riskText)
                "/v1/squadrons/${vectorMultisig.value}/health" -> jsonOk(findingsText)
                "/v1/squadrons/${vectorMultisig.value}/proposals/${vectorIndex.value}/intel" -> jsonOk(findingsText)
                "/v1/squadrons/${vectorMultisig.value}/proposals/2/intel" -> MockResponse().setResponseCode(422)
                "/v1/squadrons/${vectorMultisig.value}/proposals/9/intel" -> MockResponse().setResponseCode(404)
                "/v1/market/prices?mints=SOL,${usdc.value}" -> jsonOk(pricesText)
                "/v1/market/prices?mints=SOL,${missingMint.value}" -> jsonOk(pricesText)
                else -> MockResponse().setResponseCode(404)
            }
        }

        val live = liveRepositories(monthlySpendUsd = Exact("5000"))

        val positions = live.positions.list(vectorMultisig).requireSuccess()
        assertEquals(ContractJson.decode<List<PerpPosition>>("PerpPosition[]", positionsText), positions)

        val risk = live.risk.report(vectorMultisig).requireSuccess()
        assertEquals(ContractJson.decode<RiskReport>("RiskReport", riskText), risk)

        val health = live.risk.health(vectorMultisig).requireSuccess()
        assertEquals(ContractJson.decode<List<Finding>>("Finding[]", findingsText), health)

        val intel = live.proposals.intel(vectorMultisig, vectorIndex).requireSuccess()
        assertEquals(health, intel)
        assertIs<RepositoryResult.Unavailable>(live.proposals.intel(vectorMultisig, U64("2")))
        assertIs<RepositoryResult.NotFound>(live.proposals.intel(vectorMultisig, U64("9")))

        val beforeEmpty = apiServer.requestCount
        assertEquals(emptyMap<AssetMint, ReadingExact>(), live.market.prices(emptyList()).requireSuccess())
        assertEquals(beforeEmpty, apiServer.requestCount)

        val prices = live.market.prices(listOf(sol, usdc, sol)).requireSuccess()
        assertEquals(setOf(sol, usdc), prices.keys)
        assertEquals(Exact("138.20"), prices.getValue(sol).value)
        assertEquals(Source.V_pyth, prices.getValue(sol).source)
        assertIs<RepositoryResult.Unavailable>(live.market.prices(listOf(sol, missingMint)))
    }

    @Test
    fun serverErrorsInvalidPayloadsAndCancellationFailClosed() = runTest {
        val overviewText = readUtf8(
            repoRoot.resolve("apps/android/app/src/debug/assets/fixtures/android/overview.json"),
        )
        apiHandler = { request ->
            when (request.path) {
                "/v1/squadrons/${vectorMultisig.value}/positions" -> MockResponse()
                    .setResponseCode(400)
                    .setBody("""{"error":{"code":"INVALID_MULTISIG","message":"Enter a valid multisig address."}}""")
                "/v1/squadrons/${vectorMultisig.value}/risk" -> MockResponse()
                    .setResponseCode(302)
                    .setHeader("Location", apiServer.url("/redirect"))
                "/v1/squadrons/${vectorMultisig.value}/health" -> jsonOk("""[{"broken":true}]""")
                "/v1/squadrons/${vectorMultisig.value}/overview" -> jsonOk(overviewText) // wrong multisig in body
                "/v1/market/prices?mints=SOL" -> jsonOk("""{"SOL":{"value":138.20}}""") // float instead of exact string
                else -> MockResponse().setResponseCode(503)
            }
        }

        val live = liveRepositories()
        val badRequest = assertIs<RepositoryResult.Failure>(live.positions.list(vectorMultisig))
        assertEquals("INVALID_MULTISIG", badRequest.code)
        val redirect = assertIs<RepositoryResult.Failure>(live.risk.report(vectorMultisig))
        assertEquals("HTTP_302", redirect.code)
        assertEquals("INVALID_RESPONSE", assertIs<RepositoryResult.Failure>(live.risk.health(vectorMultisig)).code)
        assertEquals("RESPONSE_MISMATCH", assertIs<RepositoryResult.Failure>(live.squadrons.overview(vectorMultisig)).code)
        assertEquals("INVALID_RESPONSE", assertIs<RepositoryResult.Failure>(live.market.prices(listOf(AssetMint("SOL")))).code)

        // Cancellation propagates instead of becoming RepositoryResult.Failure.
        val started = CountDownLatch(1)
        val never = CountDownLatch(1)
        val slowTransport = ServerApiTransport {
            started.countDown()
            never.await()
            HttpReply(200, "[]")
        }
        val slowLive = LiveRepositories(
            config = LiveDataConfig(
                primaryRpcEndpoint = primaryRpcUrl,
                verificationRpcEndpoint = secondaryRpcUrl,
                serverBaseUrl = apiServer.url("/").toString(),
            ),
            rpcTransport = rpcTransport,
            serverTransport = slowTransport,
            ioDispatcher = Dispatchers.IO,
        ).repositories
        // On the IO pool: this test's runTest is runBlocking, whose one thread blocks on the latch below.
        val job = async(Dispatchers.IO) { slowLive.positions.list(vectorMultisig) }
        assertTrue(started.await(2, TimeUnit.SECONDS))
        job.cancelAndJoin()
        assertFailsWith<CancellationException> { job.await() }
    }

    @Test
    fun proposalGetDecodesJupiterPerpsAndPercolatorThroughDefaultAppRegistry() = runTest {
        val live = liveRepositories()

        // 1. Jupiter Perps market request decoded through default app reader.
        val jupiterIx = decodeVectorIx("packages/vectors/out/decode-jupiter/ix.json", "sol_short_open")
        val jupiterVaultTx = encodeVaultTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember1.value,
            index = vectorIndex.value,
            vaultIndex = 0,
            message = storedMessageFor(listOf(jupiterIx)),
        )
        val jupiterAccounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_active"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(jupiterVaultTx, SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(primary = jupiterAccounts, secondary = jupiterAccounts)
        val jupiterView = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()
        assertTrue(jupiterView.flags.isEmpty())
        val jupOpen = assertIs<DecodedActionPerpOpen>(jupiterView.actions.single())
        assertEquals(VenueId.V_jupiter, jupOpen.venue)
        assertEquals("SOL", jupOpen.market)
        assertEquals(Side.V_short, jupOpen.side)
        assertEquals(Exact("11"), jupOpen.sizeUsd)
        assertEquals(Exact("126.1"), jupOpen.limitPrice)

        // 2. Percolator Perps instruction (A-05p) decoded through default app reader.
        val percolatorIx = decodeVectorIx("packages/vectors/out/decode-percolator/ix.json", "matcher_open_short")
        val percolatorVaultTx = encodeVaultTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember1.value,
            index = vectorIndex.value,
            vaultIndex = 0,
            message = storedMessageFor(listOf(percolatorIx)),
        )
        val percolatorAccounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_active"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(percolatorVaultTx, SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(primary = percolatorAccounts, secondary = percolatorAccounts)
        val percolatorView = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()
        assertTrue(percolatorView.flags.isEmpty())
        val percOpen = assertIs<DecodedActionPerpOpen>(percolatorView.actions.single())
        assertEquals(VenueId.V_percolator, percOpen.venue)
        assertEquals("BTC", percOpen.market)
        assertEquals(Side.V_short, percOpen.side)
        assertEquals(Exact("0.0001"), percOpen.sizeBase)
        assertEquals(Exact("49670.418"), percOpen.limitPrice)

        // 3. Phoenix market order, collapsed deposit pair and collapsed withdrawal triple through default app reader.
        val phoenixOpenIx = decodeVectorIx("packages/vectors/out/decode-phoenix/ix.json", "sol_short_open_x1b")
        val phoenixOpenVaultTx = encodeVaultTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember1.value,
            index = vectorIndex.value,
            vaultIndex = 0,
            message = storedMessageFor(listOf(phoenixOpenIx)),
        )
        val phoenixOpenAccounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_active"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(phoenixOpenVaultTx, SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(primary = phoenixOpenAccounts, secondary = phoenixOpenAccounts)
        val phoenixOpenView = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()
        assertTrue(phoenixOpenView.flags.isEmpty())
        val phxOpen = assertIs<DecodedActionPerpOpen>(phoenixOpenView.actions.single())
        assertEquals(VenueId.V_phoenix, phxOpen.venue)
        assertEquals("SOL", phxOpen.market)
        assertEquals(Side.V_short, phxOpen.side)
        assertEquals(Exact("0.01"), phxOpen.sizeBase)
        assertEquals(Exact("59.72"), phxOpen.limitPrice)

        val phoenixWithdrawIxs = decodeVectorSequence(
            "packages/vectors/out/decode-phoenix/withdraw-approval.json",
            "withdraw_with_pinned_ember_approval",
        )
        val phoenixWithdrawVaultTx = encodeVaultTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember1.value,
            index = vectorIndex.value,
            vaultIndex = 0,
            message = storedMessageFor(phoenixWithdrawIxs),
        )
        val phoenixWithdrawAccounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_active"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(phoenixWithdrawVaultTx, SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(primary = phoenixWithdrawAccounts, secondary = phoenixWithdrawAccounts)
        val phoenixWithdrawView = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()
        assertTrue(phoenixWithdrawView.flags.isEmpty(), "Pinned Phoenix withdrawal must not raise TOKEN_DELEGATE_OR_CLOSE")
        val phxWithdraw = assertIs<DecodedActionPerpCollateral>(phoenixWithdrawView.actions.single())
        assertEquals(VenueId.V_phoenix, phxWithdraw.venue)
        assertEquals(DecodedActionPerpCollateralDirection.V_withdraw, phxWithdraw.direction)
        assertEquals(Exact("5.001468"), phxWithdraw.amount)

        // 4. Phoenix withdrawal with a non-Ember delegate still raises TOKEN_DELEGATE_OR_CLOSE through the app reader.
        val badPhoenixWithdrawIxs = decodeVectorSequence(
            "packages/vectors/out/decode-phoenix/withdraw-approval.json",
            "withdraw_with_other_delegate_raises_flag",
        )
        val badPhoenixWithdrawVaultTx = encodeVaultTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember1.value,
            index = vectorIndex.value,
            vaultIndex = 0,
            message = storedMessageFor(badPhoenixWithdrawIxs),
        )
        val badPhoenixAccounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_active"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(badPhoenixWithdrawVaultTx, SquadsAccounts.PROGRAM_ID),
        )
        configureChainState(primary = badPhoenixAccounts, secondary = badPhoenixAccounts)
        val badPhoenixView = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()
        assertEquals(listOf(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE), badPhoenixView.flags.map { it.code })
        assertEquals(3, badPhoenixView.actions.size)
        val badApprove = assertIs<DecodedActionTokenAuthority>(badPhoenixView.actions[0])
        assertEquals(DecodedActionTokenAuthorityOp.V_approve, badApprove.op)
    }

    @Test
    fun proposalGetDecodesMultiInstructionBundleWithSwapAndPercolatorThroughDefaultAppRegistry() = runTest {
        val usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
        val wsol = "So11111111111111111111111111111111111111112"
        val dexProgram = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"
        val srcAta = associatedTokenAddress(vectorVault0.value, usdc, Programs.TOKEN)
        val dstAta = associatedTokenAddress(vectorVault0.value, wsol, Programs.TOKEN)

        val computeIx = Ix(
            programId = Address(Programs.COMPUTE),
            keys = emptyList(),
            dataB64 = Base64.getEncoder().encodeToString(byteArrayOf(2) + leU32(400_000L)),
        )
        val ataIx = Ix(
            programId = Address(Programs.ATA),
            keys = listOf(
                IxKey(vectorVault0, isSigner = true, isWritable = true),
                IxKey(Address(dstAta), isSigner = false, isWritable = true),
                IxKey(vectorVault0, isSigner = false, isWritable = false),
                IxKey(Address(wsol), isSigner = false, isWritable = false),
                IxKey(Address(Programs.SYSTEM), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
            ),
            dataB64 = Base64.getEncoder().encodeToString(byteArrayOf(1)),
        )
        val swapStep = byteArrayOf(47, 1, 1) + leU32(1L) + byteArrayOf(0, 2) + leU16(10_000) + byteArrayOf(0, 1)
        val swapData = hexBytes("bb64facc31c4af14") +
            leU64(500_000_000L) +
            leU64(2_500_000_000L) +
            leU16(50) +
            leU16(0) +
            leU16(0) +
            leU32(1L) + swapStep
        val swapIx = Ix(
            programId = Address(JupiterSwap.PROGRAM),
            keys = listOf(
                IxKey(vectorVault0, isSigner = true, isWritable = true),
                IxKey(Address(srcAta), isSigner = false, isWritable = true),
                IxKey(Address(dstAta), isSigner = false, isWritable = true),
                IxKey(Address(usdc), isSigner = false, isWritable = false),
                IxKey(Address(wsol), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.EVENT_AUTHORITY), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
                IxKey(Address(dexProgram), isSigner = false, isWritable = false),
            ),
            dataB64 = Base64.getEncoder().encodeToString(swapData),
        )
        val percolatorIx = decodeVectorIx("packages/vectors/out/decode-percolator/ix.json", "matcher_open_short")
        val memoIx = Ix(
            programId = Address(Programs.MEMOS[1]),
            keys = emptyList(),
            dataB64 = Base64.getEncoder().encodeToString("Rebalance and hedge".toByteArray(Charsets.UTF_8)),
        )

        val bundleVaultTx = encodeVaultTransaction(
            multisig = vectorMultisig.value,
            creator = vectorMember1.value,
            index = vectorIndex.value,
            vaultIndex = 0,
            message = storedMessageFor(listOf(computeIx, ataIx, swapIx, percolatorIx, memoIx)),
        )
        val accounts = mapOf(
            vectorMultisig.value to rpcAccount(vectorBytes("multisig_rent_some"), SquadsAccounts.PROGRAM_ID),
            vectorProposalPda.value to rpcAccount(vectorBytes("proposal_active"), SquadsAccounts.PROGRAM_ID),
            vectorTxPda.value to rpcAccount(bundleVaultTx, SquadsAccounts.PROGRAM_ID),
            usdc to rpcAccount(encodeSplMint(decimals = 6), Programs.TOKEN),
            wsol to rpcAccount(encodeSplMint(decimals = 9), Programs.TOKEN),
        )
        configureChainState(primary = accounts, secondary = accounts)

        val live = liveRepositories()
        val view = live.proposals.get(vectorMultisig, vectorIndex).requireSuccess()
        assertTrue(view.flags.isEmpty(), "Expected no warning flags on decoded bundle, got ${view.flags}")
        assertEquals(5, view.actions.size)
        val budget = assertIs<DecodedActionComputeBudget>(view.actions[0])
        assertEquals("Compute unit limit 400000", budget.detail)
        assertIs<DecodedActionTokenAccountCreate>(view.actions[1])
        val swap = assertIs<DecodedActionSwap>(view.actions[2])
        assertEquals(AssetMint(usdc), swap.sell.mint)
        assertEquals(AssetMint(wsol), swap.buy.mint)
        assertEquals(Exact("500"), swap.sellAmount)
        assertEquals(Exact("2.4875"), swap.minBuyAmount)
        assertTrue(swap.route.contains("Whirlpool"))
        val perp = assertIs<DecodedActionPerpOpen>(view.actions[3])
        assertEquals(VenueId.V_percolator, perp.venue)
        assertEquals("BTC", perp.market)
        assertEquals(Side.V_short, perp.side)
        val memo = assertIs<DecodedActionMemo>(view.actions[4])
        assertEquals("Rebalance and hedge", memo.detail)
        assertEquals("Rebalance and hedge", view.memo)
        assertTrue(view.read.match)
        assertTrue(view.read.accounts.any { it.address.value == usdc })
        assertTrue(view.read.accounts.any { it.address.value == wsol })
    }

    private fun liveRepositories(
        serverBaseUrl: String? = apiServer.url("/").toString(),
        squadrons: List<Address> = emptyList(),
        squadronNames: Map<Address, String> = emptyMap(),
        agentKeys: Set<Address> = emptySet(),
        memberLabels: Map<Address, String> = emptyMap(),
        monthlySpendUsd: Exact? = null,
        maxScan: Int = 1000,
    ) = LiveRepositories(
        config = LiveDataConfig(
            primaryRpcEndpoint = primaryRpcUrl,
            verificationRpcEndpoint = secondaryRpcUrl,
            serverBaseUrl = serverBaseUrl,
            squadrons = squadrons,
            squadronNames = squadronNames,
            agentKeys = agentKeys,
            memberLabels = memberLabels,
            monthlySpendUsd = monthlySpendUsd,
            maxScan = maxScan,
        ),
        rpcTransport = rpcTransport,
        serverTransport = httpServer,
        ioDispatcher = Dispatchers.Unconfined,
    ).repositories

    private fun configureChainState(
        primary: Map<String, JsonObject>,
        secondary: Map<String, JsonObject>,
        spendingLimitGpa: Map<String, List<Pair<String, JsonObject>>> = emptyMap(),
        proposalGpa: Map<String, List<Pair<String, JsonObject>>> = emptyMap(),
        disableProposalGpa: Boolean = false,
        slot: Long = 381_245_117L,
    ) {
        val spendingDisc = discriminatorB58("SpendingLimit")
        val proposalDisc = discriminatorB58("Proposal")
        fun handler(map: Map<String, JsonObject>, isPrimary: Boolean): (JsonObject) -> JsonObject = { body ->
            val method = body.getValue("method").jsonPrimitive.content
            val params = body.getValue("params").jsonArray
            when (method) {
                "getMultipleAccounts" -> {
                    val keys = params[0].jsonArray.map { it.jsonPrimitive.content }
                    rpcResult(body, contextual(JsonArray(keys.map { map[it] ?: JsonNull }), slot))
                }
                "getProgramAccounts" -> {
                    val filters = params[1].jsonObject.getValue("filters").jsonArray
                    val disc = filters[0].jsonObject.getValue("memcmp").jsonObject.getValue("bytes").jsonPrimitive.content
                    val multisig = filters[1].jsonObject.getValue("memcmp").jsonObject.getValue("bytes").jsonPrimitive.content
                    if (isPrimary && disableProposalGpa && disc == proposalDisc) {
                        buildJsonObject {
                            put("jsonrpc", "2.0")
                            put("id", body.getValue("id"))
                            put("error", buildJsonObject {
                                put("code", -32601)
                                put("message", "Method disabled")
                            })
                        }
                    } else {
                        val rows = when (disc) {
                            spendingDisc -> spendingLimitGpa[multisig].orEmpty()
                            proposalDisc -> proposalGpa[multisig].orEmpty()
                            else -> emptyList()
                        }
                        val entries = JsonArray(rows.map { (pubkey, account) ->
                            buildJsonObject {
                                put("pubkey", pubkey)
                                put("account", account)
                            }
                        })
                        rpcResult(body, contextual(entries, slot))
                    }
                }
                else -> error("Unexpected RPC method $method")
            }
        }
        primaryRpcHandler = handler(primary, true)
        secondaryRpcHandler = handler(secondary, false)
    }

    private fun vectorBytes(name: String): ByteArray {
        val hex = accountCases.getValue(name).getValue("input").jsonObject.getValue("dataHex").jsonPrimitive.content
        return hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    }

    private fun rpcAccount(data: ByteArray, owner: String, lamports: Long = 10_000_000L): JsonObject = buildJsonObject {
        put("data", JsonArray(listOf(JsonPrimitive(Base64.getEncoder().encodeToString(data)), JsonPrimitive("base64"))))
        put("owner", owner)
        put("lamports", lamports)
        put("executable", false)
        put("rentEpoch", 0)
    }

    private fun contextual(value: JsonElement, slot: Long = 381_245_117L): JsonObject = buildJsonObject {
        put("context", buildJsonObject { put("slot", slot) })
        put("value", value)
    }

    private fun rpcResult(request: JsonObject, result: JsonElement): JsonObject = buildJsonObject {
        put("jsonrpc", "2.0")
        put("id", request.getValue("id"))
        put("result", result)
    }

    private fun jsonOk(body: String): MockResponse =
        MockResponse().setResponseCode(200).setHeader("Content-Type", "application/json").setBody(body)

    private fun discriminatorBytes(accountName: String): ByteArray =
        MessageDigest.getInstance("SHA-256").digest("account:$accountName".toByteArray(Charsets.UTF_8)).copyOf(8)

    private fun discriminatorB58(accountName: String): String = Base58.encode(discriminatorBytes(accountName))

    private fun encodeLookupTable(addresses: List<String>): ByteArray {
        val out = ByteArray(56 + addresses.size * 32)
        out[0] = 1
        for (i in 4..11) out[i] = 0xff.toByte()
        out[21] = 0
        addresses.forEachIndexed { i, address -> Base58.address(address).copyInto(out, 56 + i * 32) }
        return out
    }

    private fun encodeSplMint(decimals: Int): ByteArray = ByteArray(82).also { data ->
        data[44] = decimals.toByte()
        data[45] = 1 // is_initialized
    }

    private fun encodeSplTokenAccount(mint: String, owner: String): ByteArray = ByteArray(165).also { data ->
        Base58.address(mint).copyInto(data, 0)
        Base58.address(owner).copyInto(data, 32)
        data[108] = 1 // AccountState::Initialized
    }

    private fun encodeVaultTransaction(
        multisig: String,
        creator: String,
        index: String,
        vaultIndex: Int,
        message: StoredMessage,
    ): ByteArray = ByteArrayOutputStream().apply {
        write(discriminatorBytes("VaultTransaction"))
        write(Base58.address(multisig))
        write(Base58.address(creator))
        write(leU64(BigInteger(index)))
        write(255) // bump
        write(vaultIndex)
        write(255) // vaultBump
        write(leU32(0)) // ephemeralSignerBumps length
        write(MessageCodec.storedBorsh(message))
    }.toByteArray()

    private fun encodeMultisig(
        createKey: String,
        threshold: Int,
        timeLock: Long,
        transactionIndex: Long,
        members: List<Pair<String, Int>>,
    ): ByteArray = ByteArrayOutputStream().apply {
        write(discriminatorBytes("Multisig"))
        write(Base58.address(createKey))
        write(Base58.address(Programs.SYSTEM)) // autonomous configAuthority
        write(leU16(threshold))
        write(leU32(timeLock))
        write(leU64(transactionIndex))
        write(leU64(0L))
        write(0) // rentCollector = None
        write(255) // bump
        write(leU32(members.size.toLong()))
        for ((key, mask) in members) {
            write(Base58.address(key))
            write(mask)
        }
    }.toByteArray()

    private fun encodeProposal(multisig: String, index: Long, timestampSec: Long): ByteArray = ByteArrayOutputStream().apply {
        write(discriminatorBytes("Proposal"))
        write(Base58.address(multisig))
        write(leU64(index))
        write(1) // Active
        write(leU64(timestampSec))
        write(255) // bump
        write(leU32(0)) // approved
        write(leU32(0)) // rejected
        write(leU32(0)) // cancelled
    }.toByteArray()

    private fun encodeConfigChangeThreshold(
        multisig: String,
        creator: String,
        index: Long,
        newThreshold: Int,
    ): ByteArray = ByteArrayOutputStream().apply {
        write(discriminatorBytes("ConfigTransaction"))
        write(Base58.address(multisig))
        write(Base58.address(creator))
        write(leU64(index))
        write(255) // bump
        write(leU32(1)) // 1 action
        write(2) // ChangeThreshold tag
        write(leU16(newThreshold))
    }.toByteArray()

    private fun leU16(value: Int): ByteArray =
        ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN).putShort(value.toShort()).array()

    private fun leU32(value: Long): ByteArray =
        ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(value.toInt()).array()

    private fun leU64(value: Long): ByteArray =
        ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(value).array()

    private fun leU64(value: BigInteger): ByteArray {
        val raw = value.toByteArray()
        val out = ByteArray(8)
        for (i in 0 until 8) {
            val idx = raw.size - 1 - i
            out[i] = if (idx >= 0) raw[idx] else 0
        }
        return out
    }

    private fun decodeVectorIx(relativePath: String, name: String): Ix {
        val doc = Json.parseToJsonElement(readUtf8(repoRoot.resolve(relativePath))).jsonObject
        val case = doc.getValue("cases").jsonArray
            .map { it.jsonObject }
            .single { it.getValue("name").jsonPrimitive.content == name }
        return ContractJson.codec.decodeFromJsonElement(Ix.serializer(), case.getValue("input"))
    }

    private fun decodeVectorSequence(relativePath: String, name: String): List<Ix> {
        val doc = Json.parseToJsonElement(readUtf8(repoRoot.resolve(relativePath))).jsonObject
        val case = doc.getValue("cases").jsonArray
            .map { it.jsonObject }
            .single { it.getValue("name").jsonPrimitive.content == name }
        return case.getValue("inputs").jsonArray.map { ContractJson.codec.decodeFromJsonElement(Ix.serializer(), it) }
    }

    private fun associatedTokenAddress(owner: String, mint: String, tokenProgram: String): String =
        Pda.findProgramAddress(
            listOf(Base58.address(owner), Base58.address(tokenProgram), Base58.address(mint)),
            Programs.ATA,
        ).first

    private fun hexBytes(hex: String): ByteArray =
        hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

    private fun storedMessageFor(instructions: List<Ix>): StoredMessage {
        val signerWritable = linkedSetOf<String>()
        val signerReadonly = linkedSetOf<String>()
        val nonSignerWritable = linkedSetOf<String>()
        val nonSignerReadonly = linkedSetOf<String>()
        for (ix in instructions) {
            for (key in ix.keys) {
                val addr = key.pubkey.value
                when {
                    key.isSigner && key.isWritable -> signerWritable.add(addr)
                    key.isSigner -> signerReadonly.add(addr)
                    key.isWritable -> nonSignerWritable.add(addr)
                    else -> nonSignerReadonly.add(addr)
                }
            }
            nonSignerReadonly.add(ix.programId.value)
        }
        signerReadonly.removeAll(signerWritable)
        nonSignerWritable.removeAll(signerWritable)
        nonSignerWritable.removeAll(signerReadonly)
        nonSignerReadonly.removeAll(signerWritable)
        nonSignerReadonly.removeAll(signerReadonly)
        nonSignerReadonly.removeAll(nonSignerWritable)
        val allKeys = signerWritable.toList() + signerReadonly.toList() + nonSignerWritable.toList() + nonSignerReadonly.toList()
        val keyIndex = allKeys.withIndex().associate { it.value to it.index }
        return StoredMessage(
            numSigners = signerWritable.size + signerReadonly.size,
            numWritableSigners = signerWritable.size,
            numWritableNonSigners = nonSignerWritable.size,
            accountKeys = allKeys,
            instructions = instructions.map { ix ->
                StoredInstruction(
                    programIdIndex = keyIndex.getValue(ix.programId.value),
                    accountIndexes = ix.keys.map { keyIndex.getValue(it.pubkey.value) },
                    data = Base64.getDecoder().decode(ix.dataB64).map { it.toInt() and 0xff },
                )
            },
            addressTableLookups = emptyList(),
        )
    }

    private fun readUtf8(path: Path): String = Files.readAllBytes(path).toString(Charsets.UTF_8)

    private fun runTest(block: suspend CoroutineScope.() -> Unit) {
        runBlocking { block() }
    }

    private fun <T> RepositoryResult<T>.requireSuccess(): T = assertIs<RepositoryResult.Success<T>>(this).value
}
