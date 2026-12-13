import ChainCore
import Foundation

/// Public 1DEX Build v2 response for the selected synthetic vault. Exercises the
/// actual quote parser. The fixture has no blockhash, signed wire or network path.
struct SwapQuoteFixture: SwapBuildTransport {
    let vault: String

    func fetch(_ url: URL) async throws -> Data {
        guard url.host == "api.jup.ag",
              URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
                  .first(where: { $0.name == "taker" })?.value == vault else { throw SwapError.provider }
        func wire(_ item: ResolvedInstruction) throws -> [String: Any] {
            let keys: [[String: Any]] = item.accounts.map {
                ["pubkey": $0.pubkey, "isSigner": $0.isSigner, "isWritable": $0.isWritable]
            }
            return ["programId": item.programId, "accounts": keys,
                    "data": try ByteCodec.hexDecode(item.dataHex).base64EncodedString()]
        }
        let ixs = try SwapSigningFixture.instructions(vault: vault)
        let leg = [
            "inputMint": SwapAsset.usdc.tokenMint, "outputMint": SwapAsset.sol.tokenMint,
            "inAmount": "2000000", "outAmount": "34737528",
            "label": SwapVenue.one.label, "ammKey": SwapVenue.one.pool
        ]
        let plan: [String: Any] = ["swapInfo": leg, "percent": 100, "bps": 10_000]
        let response: [String: Any] = [
            "inputMint": SwapAsset.usdc.tokenMint, "outputMint": SwapAsset.sol.tokenMint,
            "inAmount": "2000000", "outAmount": "34737528", "priceImpactPct": "-0.0007",
            "slippageBps": 50, "otherAmountThreshold": "34563841",
            "swapMode": "ExactIn", "transactionVersion": 0, "routePlan": [plan],
            "setupInstructions": [try wire(ixs[0])], "swapInstruction": try wire(ixs[1]),
            "cleanupInstruction": try wire(ixs[2]), "computeBudgetInstructions": []
        ]
        return try JSONSerialization.data(withJSONObject: response)
    }
}
