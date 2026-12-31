import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  cleanPsbtText,
  validatePsbtText,
  classifyDecode,
  legacySummary,
  nativeSummary,
  analyzeSummary,
  processOutcome,
  finalizeOutcome,
  decodeParams,
  analyzeParams,
  processParams,
  finalizeParams,
  broadcastParams,
  decodePsbt,
  analyzePsbt,
  processWithWallet,
  finalizePsbt,
  broadcastHex,
} from '../../src/lib/psbtview.js';

const NATIVE = JSON.parse(readFileSync(new URL('../fixtures/psbt-native.json', import.meta.url), 'utf8'));
const LEGACY = JSON.parse(readFileSync(new URL('../fixtures/psbt-legacy.json', import.meta.url), 'utf8'));

/** Mocked node RPC per the house pattern: records every call, throws on unexpected methods. */
function makeRpc(handlers = {}) {
  const calls = [];
  const rpc = {
    calls,
    async call(method, params = [], opts) {
      calls.push({ method, params, ...(opts !== undefined ? { opts } : {}) });
      const h = handlers[method];
      if (!h) throw new Error(`unexpected RPC ${method}`);
      return h(params, opts);
    },
  };
  return rpc;
}

// ---- input text ----------------------------------------------------------

test('cleanPsbtText strips whitespace a paste or file may carry', () => {
  assert.equal(cleanPsbtText('  cHNi\ndP8B\n\tAQ==  \n'), 'cHNidP8BAQ==');
  assert.equal(cleanPsbtText(''), '');
  assert.equal(cleanPsbtText(null), '');
});

test('validatePsbtText accepts a base64 document and rejects empty or non-base64 text', () => {
  assert.deepEqual(validatePsbtText(' cHNidP8B\n'), { psbt: 'cHNidP8B', error: null });
  assert.deepEqual(validatePsbtText('   '), { psbt: '', error: 'enter a PSBT' });
  assert.deepEqual(validatePsbtText('not base64!'), { psbt: '', error: 'this does not look like a base64 PSBT' });
});

// ---- classification --------------------------------------------------------

test('classifyDecode sorts the real native and legacy decode results apart', () => {
  assert.equal(classifyDecode(NATIVE.decode), 'native');
  assert.equal(classifyDecode(LEGACY.decode), 'legacy');
  assert.equal(classifyDecode(null), null);
  assert.equal(classifyDecode({}), null);
});

// ---- legacy summary --------------------------------------------------------

test('legacySummary builds outpoint, address and amount rows from the real decode result', () => {
  const s = legacySummary(LEGACY.decode, 2);
  assert.equal(s.kind, 'legacy');
  assert.equal(s.txid, LEGACY.decode.tx.txid);
  assert.equal(s.version, 2);
  assert.equal(s.locktime, 0);
  assert.equal(s.fee, null);
  assert.deepEqual(s.inputs.map((r) => r.outpoint), [`${LEGACY.decode.tx.vin[0].txid}:0`]);
  assert.deepEqual(s.inputs.map((r) => r.sequence), [4294967295]);
  assert.deepEqual(s.outputs.map((r) => [r.value, r.addresses, r.type]), [[100n, [LEGACY.decode.tx.vout[0].scriptPubKey.addresses[0]], 'pubkeyhash']]);
});

test('legacySummary reads the optional fee, per-input signature notes and multisig shapes', () => {
  const decoded = {
    fee: 0.25,
    tx: {
      txid: 'ab'.repeat(32), version: 2, locktime: 7,
      vin: [{ txid: 'cd'.repeat(32), vout: 1, sequence: 4294967293 }],
      vout: [{ value: 1.5, n: 0, scriptPubKey: { type: 'scripthash', addresses: ['ecregtest:qza'], reqSigs: 2 } }],
    },
    inputs: [{ partial_signatures: { a: '01', b: '02' }, sighash: 81, redeem_script: '5121', hd_keypaths: { k: 'v', j: 'w' }, final_scriptwitness: '00' }],
    outputs: [{ hd_keypaths: { x: 'y' } }],
  };
  const s = legacySummary(decoded, 2);
  assert.equal(s.fee, 25n);
  const input = s.inputs[0];
  assert.equal(input.partialSignatures, 2);
  assert.equal(input.sighash, 81);
  assert.equal(input.redeemScript, '5121');
  assert.equal(input.hdKeypaths, 2);
  assert.equal(input.finalWitness, true);
  assert.deepEqual(s.outputs[0], { n: 0, value: 150n, addresses: ['ecregtest:qza'], type: 'scripthash', reqSigs: 2 });
});

test('legacySummary tolerates decode results without per-input detail maps', () => {
  const s = legacySummary(LEGACY.decode, 2);
  assert.equal(s.inputs[0].partialSignatures, 0);
  assert.equal(s.inputs[0].sighash, null);
  assert.equal(s.inputs[0].finalWitness, false);
});

// ---- native summary --------------------------------------------------------

test('nativeSummary reads the real native decode result without reinterpreting hashes', () => {
  const s = nativeSummary(NATIVE.decode);
  assert.equal(s.kind, 'native');
  assert.equal(s.psbtVersion, NATIVE.decode.psbt_version);
  assert.equal(s.chainId, NATIVE.decode.chain_id);
  assert.equal(s.txid, NATIVE.decode.tx.txid);
  assert.equal(s.version, 7);
  assert.equal(s.lock, NATIVE.decode.tx.lock);
  assert.equal(s.fee, null); // the native decode carries no fee
  assert.deepEqual(s.inputs.map((r) => r.outpoint), [`${NATIVE.decode.tx.vin[0].txid}:0`]);
  assert.deepEqual(s.inputs.map((r) => [r.pathIndex, r.witnessCount]), [[0, 1]]);
  assert.deepEqual(s.outputs.map((r) => [r.atoms, r.flags, r.branchCount]), [[1500000n, 0, 1], [4998499713n, 0, 1]]);
  assert.deepEqual(s.outputs.map((r) => r.tokenId), [null, null]);
  assert.deepEqual(s.outputs.map((r) => r.stateRoot), [null, null]);
});

test('nativeSummary shows token and state fields as data when the node reports them', () => {
  const decoded = {
    psbt_version: 1, chain_id: 'ab'.repeat(32),
    tx: { version: 7, lock: 't', txid: 'cd'.repeat(32),
      vin: [{ txid: '11'.repeat(32), vout: 2, sequence: 0, path_index: 3, witnesses: [] }],
      vout: [{ value_atoms: '10', flags: 1, token_id: 'ee'.repeat(32), state_root: 'ff'.repeat(32), branches: ['aa'.repeat(32), 'bb'.repeat(32)], paths: [[0], [1]] }] },
  };
  const s = nativeSummary(decoded);
  assert.deepEqual(s.inputs[0], { outpoint: `${'11'.repeat(32)}:2`, sequence: 0, pathIndex: 3, witnessCount: 0 });
  assert.equal(s.outputs[0].tokenId, 'ee'.repeat(32));
  assert.equal(s.outputs[0].stateRoot, 'ff'.repeat(32));
  assert.equal(s.outputs[0].branchCount, 2);
  assert.equal(s.outputs[0].pathCount, 2);
});

// ---- analyze (legacy only) --------------------------------------------------

test('analyzeSummary maps the real legacy analyze result', () => {
  const s = analyzeSummary(LEGACY.analyze, 2);
  assert.equal(s.next, 'updater');
  assert.equal(s.error, null);
  assert.equal(s.estimatedVsize, null);
  assert.deepEqual(s.inputs, [{ hasUtxo: false, isFinal: false, next: 'updater', missing: { pubkeys: 0, signatures: 0, redeemScript: 0 } }]);
});

test('analyzeSummary maps estimated size, feerate, fee and missing-signature counts', () => {
  const result = {
    inputs: [
      { has_utxo: true, is_final: false, next: 'signer', missing: { pubkeys: ['pk'], signatures: ['s1', 's2'] } },
      { has_utxo: true, is_final: true, next: 'extractor', missing: { redeemscript: '51' } },
    ],
    estimated_vsize: 222, estimated_feerate: 0.00001, fee: 0.00222, next: 'signer',
  };
  const s = analyzeSummary(result, 2);
  assert.equal(s.estimatedVsize, 222);
  assert.equal(s.estimatedFeerate, 0.00001);
  // The fee carries more precision than the currency; it still displays, as data.
  assert.equal(s.fee, '0.00222');
  assert.equal(s.next, 'signer');
  assert.deepEqual(s.inputs[0].missing, { pubkeys: 1, signatures: 2, redeemScript: 0 });
  assert.deepEqual(s.inputs[1].missing, { pubkeys: 0, signatures: 0, redeemScript: 1 });
  assert.equal(s.inputs[1].isFinal, true);
});

test('analyzeSummary carries the node error a native document would provoke', () => {
  const s = analyzeSummary({ error: 'TX decode failed' }, 2);
  assert.equal(s.error, 'TX decode failed');
});

test('fee and output amounts convert exactly when the precision fits the currency', () => {
  const decoded = {
    fee: 0.25,
    tx: { txid: 'ab'.repeat(32), version: 2, locktime: 0,
      vin: [], vout: [{ value: 1.5, n: 0, scriptPubKey: { addresses: ['a'], type: 'pubkeyhash' } }] },
  };
  const s = legacySummary(decoded, 2);
  assert.equal(s.fee, 25n);
  assert.equal(s.outputs[0].value, 150n);
});

// ---- process and finalize outcomes -----------------------------------------

test('processOutcome reads the real native process result including signed slot count', () => {
  const o = processOutcome(NATIVE.process);
  assert.equal(o.complete, true);
  assert.equal(o.signedSlots, 1);
  assert.equal(o.error, null);
  assert.equal(typeof o.psbt, 'string');
  assert.notEqual(o.psbt, NATIVE.funded.psbt);
});

test('processOutcome reads an incomplete legacy process result', () => {
  const o = processOutcome(LEGACY.process);
  assert.equal(o.complete, false);
  assert.equal(o.signedSlots, null);
  assert.equal(typeof o.psbt, 'string');
});

test('processOutcome surfaces the native error field when signing is incomplete', () => {
  const o = processOutcome({ psbt: 'cHNi', complete: false, error: 'some slots missing' });
  assert.equal(o.complete, false);
  assert.equal(o.error, 'some slots missing');
});

test('finalizeOutcome reads complete extraction and an unfinished finalize', () => {
  const done = finalizeOutcome(NATIVE.finalize);
  assert.equal(done.complete, true);
  assert.equal(typeof done.hex, 'string');
  assert.equal(done.error, null);
  const stuck = finalizeOutcome(LEGACY.finalize);
  assert.equal(stuck.complete, false);
  assert.equal(stuck.hex, null);
  assert.equal(typeof stuck.psbt, 'string');
});

// ---- exact RPC parameters ----------------------------------------------------

test('parameter builders produce the exact positional arrays', () => {
  const psbt = 'cHNidP8B';
  assert.deepEqual(decodeParams(psbt), [psbt]);
  assert.deepEqual(analyzeParams(psbt), [psbt]);
  // Sign on; the sighash parameter stays off so the node default governs both formats.
  assert.deepEqual(processParams(psbt), [psbt, true]);
  assert.deepEqual(finalizeParams(psbt), [psbt, true]);
  assert.deepEqual(finalizeParams(psbt, false), [psbt, false]);
  assert.deepEqual(broadcastParams('0123'), ['0123']);
});

// ---- wallet-bound calls -------------------------------------------------------

test('decodePsbt and analyzePsbt are node-level calls with the exact parameter array', async () => {
  const psbt = 'cHNidP8B';
  const rpc = makeRpc({ decodepsbt: () => ({}), analyzepsbt: () => ({}) });
  await decodePsbt(rpc, psbt);
  await analyzePsbt(rpc, psbt);
  assert.deepEqual(rpc.calls, [
    { method: 'decodepsbt', params: [psbt] },
    { method: 'analyzepsbt', params: [psbt] },
  ]);
});

test('processWithWallet binds walletprocesspsbt to the named wallet', async () => {
  const rpc = makeRpc({ walletprocesspsbt: () => ({ complete: true }) });
  await processWithWallet(rpc, 'w1', 'cHNidP8B');
  assert.deepEqual(rpc.calls, [{ method: 'walletprocesspsbt', params: ['cHNidP8B', true], opts: { wallet: 'w1' } }]);
});

test('finalizePsbt and broadcastHex are node-level calls with the exact parameter array', async () => {
  const rpc = makeRpc({ finalizepsbt: () => ({}), sendrawtransaction: () => 'aa'.repeat(32) });
  await finalizePsbt(rpc, 'cHNidP8B');
  await broadcastHex(rpc, 'deadbeef');
  assert.deepEqual(rpc.calls, [
    { method: 'finalizepsbt', params: ['cHNidP8B', true] },
    { method: 'sendrawtransaction', params: ['deadbeef'] },
  ]);
});
