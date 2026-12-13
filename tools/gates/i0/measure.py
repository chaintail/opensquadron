"""Child of build.mjs. Measure encrypted requests, returning only byte counts."""

import ctypes as c
from ctypes.util import find_library
import json
import secrets
import sys
from urllib.parse import urlencode


def require(ok):
    if not ok:
        raise SystemExit("The local encryption check failed")


def base58(data):
    digits = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    value = int.from_bytes(data, "big")
    encoded = ""
    while value:
        value, tail = divmod(value, 58)
        encoded = digits[tail] + encoded
    return "1" * (len(data) - len(data.lstrip(b"\0"))) + encoded


def sodium():
    name = find_library("sodium")
    if not name:
        raise SystemExit("This offline check needs an installed libsodium")
    library = c.CDLL(name)
    pointer = c.c_void_p
    for function, arguments in {
        "sodium_init": [],
        "crypto_box_keypair": [pointer, pointer],
        "crypto_box_beforenm": [pointer, pointer, pointer],
        "crypto_secretbox_easy": [pointer, pointer, c.c_ulonglong, pointer, pointer],
        "crypto_secretbox_open_easy": [pointer, pointer, c.c_ulonglong, pointer, pointer],
    }.items():
        method = getattr(library, function)
        method.argtypes = arguments
        method.restype = c.c_int
    library.sodium_memzero.argtypes = [pointer, c.c_size_t]
    library.sodium_memzero.restype = None
    require(library.sodium_init() >= 0)
    return library


def trial(library, plaintext):
    # Fresh, unrelated X25519 peers for each preflight/request pair.
    # No Ed25519 signing operations or wallet keys.
    app, app_secret, wallet, wallet_secret, send, receive = (
        c.create_string_buffer(32) for _ in range(6)
    )
    try:
        require(library.crypto_box_keypair(app, app_secret) == 0)
        require(library.crypto_box_keypair(wallet, wallet_secret) == 0)
        require(library.crypto_box_beforenm(send, wallet, app_secret) == 0)
        require(library.crypto_box_beforenm(receive, app, wallet_secret) == 0)
        require(secrets.compare_digest(send.raw, receive.raw))
        results = {}
        for phase, nonce in (("preflight", b"\x01" * 24), ("request", secrets.token_bytes(24))):
            cipher = c.create_string_buffer(len(plaintext) + 16)
            require(library.crypto_secretbox_easy(cipher, plaintext, len(plaintext), nonce, send) == 0)
            check = c.create_string_buffer(len(plaintext))
            unlock = library.crypto_secretbox_open_easy
            require(unlock(check, cipher, len(cipher), nonce, receive) == 0)
            require(check.raw == plaintext)
            tamper = bytes([cipher.raw[0] ^ 1]) + cipher.raw[1:]
            require(unlock(check, tamper, len(cipher), nonce, receive) != 0)
            request_id = "0" * 32 if phase == "preflight" else secrets.token_hex(16)
            for provider in ("phantom", "solflare"):
                query = urlencode({
                    "dapp_encryption_public_key": base58(app.raw),
                    "nonce": base58(nonce),
                    "redirect_link": f"opensquadron://wallet/{provider}/sign/{request_id}",
                    "payload": base58(cipher.raw),
                })
                # No navigation or network action. Keep only the length.
                url = f"https://{provider}.com/ul/v1/signTransaction?{query}"
                results[f"{provider}-{phase}"] = len(url.encode("ascii"))
        return results
    finally:
        for private in (app_secret, wallet_secret, send, receive):
            library.sodium_memzero(private, 32)


if __name__ == "__main__":
    lib = sodium()
    records = json.load(sys.stdin)
    require(len(records) == 27)
    output = []
    for record in records:
        body = record.encode("ascii")
        require(0 < len(body) < 2400)
        output.append([trial(lib, body) for _ in range(8)])
    json.dump(output, sys.stdout)
