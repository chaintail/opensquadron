import { rpc } from "../rpc.mjs";
import { PublicKey } from "@solana/web3.js";
for (const id of ["EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB","SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf"]) {
  const a = await rpc("getAccountInfo", [id, { encoding: "base64" }]);
  const pd = new PublicKey(Buffer.from(a.value.data[0], "base64").subarray(4, 36));
  const p = await rpc("getAccountInfo", [pd.toBase58(), { encoding: "base64", dataSlice: { offset: 0, length: 16 } }]);
  console.log(id, "deploySlot", Buffer.from(p.value.data[0], "base64").readBigUInt64LE(4));
}
