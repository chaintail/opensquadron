package com.opensquadron.app.data.live

import com.opensquadron.app.feature.sign.SignCrypto
import kotlin.test.assertEquals
import org.junit.Test

/** Digest oracle from @sqds/multisig 2.1.4 Batch and VaultBatchTransaction serializers.
 * Parent and child message inputs match the public SDK vectors used by web. */
class BatchSdkProofTest {
    @Test fun headerAndEveryMessageMatchIndependentSdkBytesIncludingTheFinalUnsignedOrdinal() {
        val fixture = BatchFixture()
        fun digest(address: String) = SignCrypto.sha256Hex(fixture.records.getValue(address).bytes)
        assertEquals("GMKDDMKJFLbyrQnnjDJMZk9CWzP7irnFgqn9UsfyoCy", fixture.tx)
        assertEquals("3704b5dcd35245def3af77b2685c2752113c924c7d088fa6928276a686321e1c", digest(fixture.tx))
        fun checkPair(number: Long, address: String, direct: String, lookup: String) {
            assertEquals(address, fixture.child(number))
            fixture.add(number)
            assertEquals(direct, digest(address))
            fixture.withLookup(number)
            assertEquals(lookup, digest(address))
        }
        checkPair(1L, "3deJA2VJCU4hHDezk55n76Gy7sVxRHCawHEpuKCbmXSx",
            "a20f002e438aafdb58f2a1f63f86d01a1a1b36f8e85595d733e531ddbe554270",
            "385f64c41b8321db70bd743d32f2f7b4413ba38b823bf59719f5c6fcb1e528f2")
        checkPair(2L, "5maQawmwNZUi3Jd635rXS9cA6fVFrpFNriHZahXrKVMn",
            "6c4e45c6f6aad4d7b62f4b6eab7e99c6433012bd9daa7b22ed10791c6de0857b",
            "9475d78f3ce994a1530b306e256a51c6e281103fae87107accf4e83198989a8a")
        checkPair(3L, "9J7zVcuh7K9M4HLqZYuaRY6FSHauggibnuv4zwnUK7S2",
            "6c4e45c6f6aad4d7b62f4b6eab7e99c6433012bd9daa7b22ed10791c6de0857b",
            "9475d78f3ce994a1530b306e256a51c6e281103fae87107accf4e83198989a8a")
        checkPair(4L, "Bhq87Td3vmH6vutq76iUZmhrgGken2jf9yMghKzrKGee",
            "8b10afee3050c85914e8ed3a62ff9c655c8117139010ea9cdcd45815615e3085",
            "d66c27e9b0ff40a148cb28b776083e119822cebd46e41e26c04c00a94321291f")
        checkPair(5L, "7SomC6B6vrsDgnboXeqQjFp7NAEU8j6YshdFJTcDmM2n",
            "95399d4758cfcd87894121f85973b7c9374b93fd3a9518d91f4e47ebe291df22",
            "d7b18726b3d7b32c07c41490ee8d5be10f386baa56d6bfabd5d9e633e561653a")
        checkPair(6L, "GdRWyhza9bD3jAxvUevdR3xZ6D8MoGxKxYxRgoXhNVjt",
            "6c4e45c6f6aad4d7b62f4b6eab7e99c6433012bd9daa7b22ed10791c6de0857b",
            "9475d78f3ce994a1530b306e256a51c6e281103fae87107accf4e83198989a8a")
        checkPair(7L, "EURJvkBnVnwfttrt3LMWh3JJDDKKAPzWusjqCeBf2di5",
            "a20f002e438aafdb58f2a1f63f86d01a1a1b36f8e85595d733e531ddbe554270",
            "385f64c41b8321db70bd743d32f2f7b4413ba38b823bf59719f5c6fcb1e528f2")
        checkPair(4294967295L, "HTp5QeLxgLzAC3wsyj88wZN84i1VaYk7DS1mNgRg8B93",
            "a20f002e438aafdb58f2a1f63f86d01a1a1b36f8e85595d733e531ddbe554270",
            "385f64c41b8321db70bd743d32f2f7b4413ba38b823bf59719f5c6fcb1e528f2")
    }
}
