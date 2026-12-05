package opensquadron.chaincore.decode.core

import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58

/** Signing callers supply metadata from device reads verified against both RPC endpoints. */
data class DecodeContext(
    val assets: Map<String, AssetRef> = emptyMap(),
    val tokenAccounts: Map<String, AssetRef> = emptyMap(),
    /** Locally derived Squads vault address for the proposal being decoded, when known. */
    val vault: String? = null,
    /** Two-endpoint verified Percolator portfolio address -> owner address. */
    val percolatorPortfolioOwners: Map<String, String> = emptyMap(),
    /** When true, Percolator bilateral trades and portfolio closes require verified portfolio ownership. */
    val requireVerifiedPortfolioOwners: Boolean = false,
    /** Squadron-derived keys (vault PDAs and ephemeral signers) refused as bilateral counterparties. */
    val squadronKeys: Set<String> = emptySet(),
)

data class DecodeResult(val actions: List<DecodedAction>, val flags: List<RiskFlag> = emptyList())

fun interface InstructionDecoder {
    /** null means this instruction cannot be fully represented by the decoder. */
    fun decode(instruction: Ix, context: DecodeContext): DecodeResult?
}

/** Caller-owned registry; unsupported or malformed bytes stay visible as an unknown action. */
class DecoderRegistry {
    private val decoders = mutableMapOf<String, InstructionDecoder>()

    fun register(programId: String, decoder: InstructionDecoder): DecoderRegistry = apply {
        Base58.address(programId)
        require(programId !in decoders) { "Decoder already registered for $programId" }
        decoders[programId] = decoder
    }

    fun decode(instruction: Ix, context: DecodeContext = DecodeContext()): DecodeResult {
        // Invalid envelope data cannot safely be rendered even as raw bytes.
        val bytes = decodeBase64(instruction.dataB64)
        Base58.address(instruction.programId.value)
        instruction.keys.forEach { Base58.address(it.pubkey.value) }
        val decoder = decoders[instruction.programId.value]
        val result = try { decoder?.decode(instruction, context) } catch (_: Exception) { null }
        if (result != null && result.actions.isNotEmpty()) return result
        return DecodeResult(listOf(DecodedActionUnknown(programId = instruction.programId,
            accounts = instruction.keys.toList(), dataHex = bytes.hex())), listOf(riskFlag(
            RiskCode.V_UNKNOWN_PROGRAM, mapOf("programId" to instruction.programId.value,
                "reason" to if (decoder == null) "unregisteredProgram" else "unsupportedOrMalformedInstruction"))))
    }

    fun decodeAll(instructions: List<Ix>, context: DecodeContext = DecodeContext()): DecodeResult {
        val results = instructions.map { decode(it, context) }
        return DecodeResult(results.flatMap { it.actions }, results.flatMap { it.flags })
    }
}

internal fun riskFlag(code: RiskCode, evidence: Map<String, String>): RiskFlag =
    RiskFlag(code, Severity.V_danger, RiskFlagEnforcement.V_advisory, evidence)

internal fun action(value: DecodedAction, vararg flags: RiskFlag): DecodeResult = DecodeResult(listOf(value), flags.toList())
internal fun Ix.key(index: Int): Address = keys.getOrNull(index)?.pubkey
    ?: throw IllegalArgumentException("Missing instruction account $index")

internal fun unknownResult(ix: Ix, vararg extraFlags: RiskFlag): DecodeResult = DecodeResult(
    listOf(DecodedActionUnknown(programId = ix.programId, accounts = ix.keys.toList(), dataHex = decodeBase64(ix.dataB64).hex())),
    listOf(riskFlag(RiskCode.V_UNKNOWN_PROGRAM, mapOf("programId" to ix.programId.value, "reason" to "unsupportedOrMalformedInstruction"))) + extraFlags,
)

fun createDecoderRegistry(): DecoderRegistry = DecoderRegistry()
    .register(Programs.SYSTEM, InstructionDecoder(::decodeSystem))
    .register(Programs.TOKEN, InstructionDecoder(::decodeToken))
    .register(Programs.TOKEN_2022, InstructionDecoder(::decodeToken))
    .register(Programs.ATA, InstructionDecoder(::decodeAssociatedToken))
    .register(Programs.COMPUTE, InstructionDecoder(::decodeCompute))
    .register(Programs.BPF_UPGRADEABLE_LOADER, InstructionDecoder(::decodeLoader))
    .register(Programs.STAKE, InstructionDecoder(::decodeStake))
    .register(Programs.VOTE, InstructionDecoder(::decodeVote))
    .register(JupiterRequests.PROGRAM, InstructionDecoder { ix, _ -> JupiterRequests.decode(ix) })
    .also { registry -> Programs.MEMOS.forEach { id ->
        registry.register(id, InstructionDecoder { ix, _ ->
            // Match TextDecoder's default BOM handling without changing System seed strings.
            action(DecodedActionMemo(detail = utf8(decodeBase64(ix.dataB64)).removePrefix("\uFEFF")))
        })
    } }

object Programs {
    const val SYSTEM = "11111111111111111111111111111111"
    const val TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
    const val TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
    const val ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
    const val COMPUTE = "ComputeBudget111111111111111111111111111111"
    const val BPF_UPGRADEABLE_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111"
    const val STAKE = "Stake11111111111111111111111111111111111111"
    const val VOTE = "Vote111111111111111111111111111111111111111"
    val MEMOS = listOf("Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH",
        "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo")
}
