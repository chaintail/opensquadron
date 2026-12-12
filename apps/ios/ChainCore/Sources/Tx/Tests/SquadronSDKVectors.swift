// Public Ed25519 points and unsigned wire digests from @sqds/multisig 2.1.4.
// Wallet points are 1...16 times the standard base point. No private keys.
enum SquadronSDKVectors {
    static let mixedOrder = "6YMf8GmAx3WZ4EB5yrq8hN4WHmoYnSM8WBLRNmQqGigR"
    static let createKey = "4nydubD4zJgDakhqey3MrbiQWXjkqndtW1LWTaHcmUR8"
    static let treasury = "BePAqtRLhs66QcYBB1EksW6JtNFpgiDn3hi4BgRTW6u3"
    static let blockhash = "3SzDkEZkWF9SkgeUqmPBfiyaxrUiFBHKs55nUTEFQg9b"
    static let members = [
        "6x5SYnLroiN7WYq8NQYU9KHcH4YjpBbwpUfVu3EB7ieH",
        "Ea7xtAAqsG7dT5vCQwGK18NUMSJFwavDDphEfaF3Nfe1",
        "FKKURiWnepCqdgkaH5z4jvwvDaF1w2pCNEbSPX8VdxTs",
        "4AjNauS9gWPDcXDSMifhtdRyvJjN5EbAiCBAEcFUDMuY",
        "H1Cv8CdkaGFgpxhcP5qbEgqtNBRuy3Jz9fPMB9WCiWRc",
        "HTQAo36YsPFsiexDqwZBpEMTwoHKCsznVKjXDsNmb5nL",
        "DQkurkeUr1yjS59aHLwwk68JBymnGN6yNjUuTvyw5m28",
        "DAUCFTe4go1Uu57pzyohYNH4SqAcUVWprFdhKFMJ1rvk",
        "DzAYDXSj5uQcuvnSeam2a4XRfWkAxvkR3Ppr8hDMvga2",
        "3zeXMuio3QQLyPxXiBvzB2GKhkYFZUhNSB2bRpUujURx",
        "2J1QDkN5bHhKmu5m9MqCLWyMfNXh1eXGf2qxJMHvXw7z",
        "HpUKQ35g1RtUdkwgameb1CMGsWnTs49omkQ9AG1jvL9V",
        "9d8pv8cW9YVZ68h6EQHgDp6vdx6fdsA1JzafkgAJxnjs",
        "4r8A2ztbmEE1FBA7iuXrMfd379oY5JL3EfNAcR3T1P2V",
        "G2uShgicTzy1nuS3fsVRbE7SgpfbYgArdnsEhPNZxa49",
        "GpwfEbYbG2WpE3kvZkyPPeDMA4Mqo4p4zQCiGivvcnwy",
    ]
    static let cases: [(count: Int, reclaim: Bool, digest: String)] = [
        (1, false, "7b247212626314ffeb7066be7fe54b9ab76065ca2fa274ee4226a78477ea0544"),
        (1, true, "5a9e52372201f3b1f6c2788d7101b8adead34485eebebe73e3f2f292a4f40439"),
        (2, false, "49485c6726b424b3f1ebb4edc7a55b6f640786c5988675bdeb6b8a385b7a8fcd"),
        (2, true, "7a1388fb537070f47ef8e151e717ba5208331ec2b08611edad3f390d435e213a"),
        (16, false, "addfea5728f9aab7c3afa947b58e1a8087435d183db3387e3895265979f1a4fc"),
        (16, true, "a6ba2c1be9873727775c35a5bcfb97ac41db43e7cf8d62d95606975dd6adb470"),
    ]
}
