import { PublicKey, AddressLookupTableAccount, ComputeBudgetProgram, TransactionInstruction, TransactionMessage, Transaction, VersionedTransaction } from '@solana/web3.js';
import * as sdk from '@sqds/multisig';
import { decompileStoredMessage, parseStoredMessage } from '@opensquadron/decode';

const key = value => new PublicKey(value);
const bytes = hex => Buffer.from(hex, 'hex');
const hex = value => Buffer.from(value).toString('hex');
function json(value) {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'bigint' || value?.constructor?.isBN?.(value)) return String(value);
  if (value instanceof PublicKey) return value.toBase58();
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map(json);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,json(v)]));
  throw Error('Unsupported output value');
}
function revive(value) {
  if (Array.isArray(value)) return value.every(v => Number.isInteger(v) && v >= 0 && v <= 255) ? Uint8Array.from(value) : value.map(revive);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,revive(v)]));
  if (typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) {
    try { return key(value); } catch { /* non-address text remains text */ }
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  return value;
}
const ix = value => new TransactionInstruction({ programId:key(value.programId), keys:value.accounts.map(k => ({...k,pubkey:key(k.pubkey)})), data:bytes(value.dataHex) });
const ixJson = value => ({ programId:value.programId.toBase58(), accounts:json(value.keys), dataHex:hex(value.data), discriminator:Array.from(value.data.subarray(0,8)) });
const tables = input => (input ?? []).map(t => new AddressLookupTableAccount({key:key(t.key),state:{...t,authority:t.authority ? key(t.authority):undefined,deactivationSlot:BigInt(t.deactivationSlot),addresses:t.addresses.map(key)}}));

/** All account/table bytes are supplied by the caller; this adapter has no transport. */
export async function execute(input) {
  const transactionPda = sdk.getTransactionPda({multisigPda:key(input.multisig),index:BigInt(input.transactionIndex)})[0];
  const localTables = tables(input.lookupTables);
  const connection = new Proxy({
    async getAccountInfo(address) {
      if (!address.equals(transactionPda)) throw Error('Unexpected account read');
      return {data:bytes(input.vaultTransactionDataHex),owner:sdk.PROGRAM_ID,executable:false,lamports:0,rentEpoch:0};
    },
    async getAddressLookupTable(address) {
      const value = localTables.find(t => t.key.equals(address));
      if (!value) throw Error('Missing local lookup table');
      return {context:{slot:0},value};
    },
  }, {get(target, property) {
    if (!Object.hasOwn(target, property)) throw Error(`Transport unavailable: ${String(property)}`);
    return target[property];
  }});
  return sdk.instructions.vaultTransactionExecute({connection,multisigPda:key(input.multisig),transactionIndex:BigInt(input.transactionIndex),member:key(input.member)});
}

export function derive(input) {
  const args = {...revive(input.parameters),programId:key(input.programId)};
  const result = input.derivation === 'PublicKey.findProgramAddressSync'
    ? PublicKey.findProgramAddressSync(input.seedsHex.map(bytes),key(input.programId))
    : sdk[input.derivation](args);
  if (PublicKey.isOnCurve(result[0].toBytes())) throw Error('PDA is on curve');
  // Verify every skipped bump actually lies on curve: never replace the curve test with a stub.
  for (let bump=255;bump>result[1];bump--) {
    let rejected = false;
    try { PublicKey.createProgramAddressSync([...input.seedsHex.map(bytes),Buffer.from([bump])],key(input.programId)); }
    catch (error) { if (!String(error).includes('off the curve')) throw error; rejected=true; }
    if (!rejected) throw Error(`Skipped valid bump ${bump}`);
  }
  return {address:result[0].toBase58(),bump:result[1]};
}
export async function buildInstruction(input) {
  let value;
  if (input.builder === 'instructions.vaultTransactionExecute') value=(await execute(input)).instruction;
  else if (input.builder.startsWith('ComputeBudgetProgram.')) value=ComputeBudgetProgram[input.builder.split('.')[1]](input.args);
  else value=input.args === null ? sdk.generated[input.builder](revive(input.accounts)) : sdk.generated[input.builder](revive(input.accounts),revive(input.args));
  return ixJson(value);
}
export function decodeMessage(input, expected) {
  const message=new TransactionMessage({payerKey:key(input.vault),recentBlockhash:input.blockhash,instructions:input.instructions.map(ix)});
  const compact=sdk.utils.transactionMessageToMultisigTransactionMessageBytes({message,addressLookupTableAccounts:tables(input.lookupTables),vaultPda:key(input.vault)});
  const parsed=parseStoredMessage(compact,'compact');
  const [borsh]=sdk.generated.vaultTransactionMessageBeet.serialize(parsed);
  // Decode the immutable oracle's stored bytes too, rather than only a self round trip.
  const stored=parseStoredMessage(bytes(expected.storedBorshHex));
  const resolved=decompileStoredMessage(stored,{lookupTables:tables(input.lookupTables)}).map(v=>({programId:v.programId,accounts:v.keys,dataHex:hex(Buffer.from(v.dataB64,'base64'))}));
  if (canonical(json(stored)) !== canonical(json(parsed))) throw Error('Compact/stored message mismatch');
  return {compactHex:hex(compact),storedBorshHex:hex(borsh),message:json(stored),resolvedInstructions:resolved};
}
export async function buildTransaction(input, name) {
  let tx;
  if (name === 'approve_legacy') {
    const approve=sdk.instructions.proposalApprove({multisigPda:key(input.multisig),transactionIndex:BigInt(input.transactionIndex),member:key(input.member)});
    tx=new Transaction({feePayer:key(input.feePayer),recentBlockhash:input.blockhash}).add(approve);
  } else if (name.startsWith('execute_')) {
    const {instruction,lookupTableAccounts}=await execute(input);
    tx=new VersionedTransaction(new TransactionMessage({payerKey:key(input.feePayer),recentBlockhash:input.blockhash,instructions:[instruction]}).compileToV0Message(lookupTableAccounts));
  } else if (name === 'create_v0_with_create_key') {
    tx=sdk.transactions.multisigCreateV2({...revive(input),blockhash:input.blockhash});
  } else throw Error(`Unsupported transaction ${name}`);
  const wire=tx instanceof Transaction ? tx.serialize({requireAllSignatures:false,verifySignatures:false}):tx.serialize();
  const message=tx instanceof Transaction ? tx.compileMessage():tx.message;
  const signers=message.staticAccountKeys.slice(0,message.header.numRequiredSignatures);
  return {version:message.version,wireHex:hex(wire),messageHex:hex(message.serialize()),byteLength:wire.length,requiredSigners:json(signers),signatures:signers.map(()=> '00'.repeat(64))};
}
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export async function run(files) {
  const start=Date.now(); const results=[];
  for (const file of files) {
    const began=Date.now(), cases=[];
    for (const vector of file.cases) {
      try {
        let actual;
        if (file.name==='squads/pda.json') actual=derive(vector.input);
        else if (file.name==='squads/accounts.json') {
          const [value, consumed]=sdk.accounts[vector.input.accountType].deserialize(bytes(vector.input.dataHex));
          if (consumed!==vector.input.dataHex.length/2) throw Error('Account bytes not fully consumed');
          actual=json(value);
          if (hex(value.serialize()[0]) !== vector.input.dataHex) throw Error('Account round trip differs');
        } else if (file.name==='squads/ix.json') actual=await buildInstruction(vector.input);
        else if (file.name==='squads/message.json') actual=decodeMessage(vector.input,vector.expected);
        else if (file.name==='squads/tx.json') actual=await buildTransaction(vector.input,vector.name);
        else throw Error(`Unsupported vector file ${file.name}`);
        const actualBytes=canonical(actual), expectedBytes=canonical(vector.expected);
        cases.push({name:vector.name,status:actualBytes===expectedBytes?'pass':'fail',...(actualBytes===expectedBytes?{}:{error:'Byte comparison differs',actual})});
      } catch(error) { cases.push({name:vector.name,status:'fail',error:String(error),stack:error.stack}); }
    }
    results.push({file:file.name,sha256:file.sha256,status:cases.length>0&&cases.every(c=>c.status==='pass')?'pass':'fail',total:cases.length,passed:cases.filter(c=>c.status==='pass').length,durationMs:Date.now()-began,cases});
  }
  const required=['pda','accounts','ix','message','tx'].map(name=>`squads/${name}.json`);
  const complete=results.length===required.length && required.every(name=>results.filter(r=>r.file===name).length===1);
  return {status:complete&&results.every(r=>r.status==='pass')?'pass':'fail',durationMs:Date.now()-start,files:results};
}
