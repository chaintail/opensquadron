import ChainCore
import Foundation

/// Public direct 1DEX Build v2 wire, rebound to an in-memory vault.
enum SwapSigningFixture {
    static func instructions(vault: String) throws -> [ResolvedInstruction] {
        let source = try SwapAsset.usdc.account(vault)
        let target = try SwapAsset.sol.account(vault)
        let token = DecodePrograms.token
        let router = JupiterSwap.program
        func key(_ value: String, write: Bool = false, sign: Bool = false) -> ResolvedAccountMeta {
            .init(pubkey: value, isSigner: sign, isWritable: write)
        }
        let swap: [ResolvedAccountMeta] = [
            key(vault, sign: true), key(source, write: true), key(target, write: true),
            key(SwapAsset.usdc.mint), key(SwapAsset.sol.tokenMint), key(token), key(token),
            key(router), key("D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf"), key(router),
            key(SwapVenue.one.program), key("5nmAbnjJfW1skrPvYjLTBNdhoKzJfznnbvDcM8G2U7Ki"),
            key(SwapVenue.one.pool, write: true), key("Enc6rB84ZwGxZU8aqAF41dRJxg3yesiJgD7uJFVhMraM"),
            key("AHFAv95Z67xnPYuHTf5a9uMEHdXFvbQvwc4EazY3tpt7", write: true),
            key("HZ5JFB1ZoZs6NQLr7bb4MMEXDgty4Vs1ZghoyX35mNnV", write: true),
            key(vault, write: true), key(source, write: true), key(target, write: true),
            key("DhqdGGgkAnj8AYqh2zbb8JRS3bfZZ8j2JQTQZ739moCk", write: true),
            key("52ZjrBJDGueUBegcdknHZcwa5bnAiJcAJ65hgymxDdRB", write: true), key(token)
        ]
        return [
            .init(programId: DecodePrograms.associatedToken, accounts: [
                key(vault, write: true, sign: true), key(target, write: true), key(vault),
                key(SwapAsset.sol.tokenMint), key(DecodePrograms.system), key(token)
            ], dataHex: "01"),
            .init(programId: router, accounts: swap, dataHex: "bb64facc31c4af1480841e0000000000780d120200000000320000000000010000003010270001"),
            .init(programId: token, accounts: [
                key(target, write: true), key(vault, write: true), key(vault, sign: true)
            ], dataHex: "09")
        ]
    }

    static func message(vault: String) throws -> StoredMessage {
        try StoredMessageCodec.compile(
            vault: vault, blockhash: DecodePrograms.system, instructions: instructions(vault: vault)
        ).message
    }
}
