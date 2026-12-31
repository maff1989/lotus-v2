import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUtxos,
  outpointKey,
  lockParams,
  lockInput,
  loadInputs,
  fundedPsbtParams,
  sendOptions,
} from '../../src/lib/coincontrol.js';
import { RpcError } from '../../src/lib/rpc.js';
import { encode } from '../../src/lib/xpiaddr.js';
import { hexToBytes } from '../../src/lib/mining-hashes.js';

const T1 = 'ab'.repeat(32);
const T2 = 'cd'.repeat(32);
const T3 = 'ef'.repeat(32);
const T4 = '12'.repeat(32);

const UNSPENTS = [
  { txid: T1, vout: 0, address: 'ecregtest:qqtestaddress', label: 'coffee', scriptPubKey: '76a9140088ac',
    amount: 12.5, confirmations: 6, spendable: true, solvable: true, safe: true },
  { txid: T2, vout: 3, address: 'ecregtest:qrfresh', scriptPubKey: '76a9140188ac',
    amount: 0.25, confirmations: 1, spendable: true, solvable: true, safe: true },
  { txid: T3, vout: 1, address: 'ecregtest:qrwatch', label: 'watch only', scriptPubKey: '00',
    amount: 100, confirmations: 120, spendable: false, solvable: true, safe: true },
  { txid: T4, vout: 2, address: 'ecregtest:qruns', scriptPubKey: '01',
    amount: 1.5, confirmations: 0, spendable: true, solvable: true, safe: false },
];
const LOCKED = [{ txid: T2, vout: 3 }];

function profile(decimals = 2) {
  return { decimals, ticker: 'XEC', features: { nativeTransactions: false } };
}

const NATIVE_ROOT = '11'.repeat(32);
const NATIVE_POLICY_SCRIPT = `00${'00'.repeat(8)}01${NATIVE_ROOT}010100`;

function nativeProfile() {
  return { decimals: 6, address: { nativeHrp: 'rxpi' }, features: { nativeTransactions: true } };
}

function withoutT2() {
  return UNSPENTS.filter((u) => !(u.txid === T2 && u.vout === 3));
}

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
    async batch(batchCalls, opts) {
      calls.push({
        batch: batchCalls.map(([method, params = []]) => ({ method, params })),
        ...(opts !== undefined ? { opts } : {}),
      });
      return Promise.all(batchCalls.map(async ([method, params = []]) => {
        const h = handlers[method];
        if (!h) return new RpcError(-1, `unexpected RPC ${method}`, method);
        try {
          return await h(params, opts);
        } catch (e) {
          return new RpcError(-1, String(e?.message ?? e), method);
        }
      }));
    },
  };
  return rpc;
}

test('normalizeUtxos keeps listunspent order and applies lock state with exact outpoints', () => {
  const rows = normalizeUtxos(UNSPENTS, LOCKED, 2);
  assert.deepEqual(rows.map((r) => [r.txid, r.vout]), [[T1, 0], [T2, 3], [T3, 1], [T4, 2]]);
  assert.deepEqual(rows.map((r) => r.units), [1250n, 25n, 10000n, 150n]);
  assert.deepEqual(rows.map((r) => r.locked), [false, true, false, false]);
  assert.deepEqual(rows.map((r) => r.confirmations), [6, 1, 120, 0]);
  assert.equal(rows[0].address, 'ecregtest:qqtestaddress');
  assert.equal(rows[0].label, 'coffee');
  assert.equal(rows[1].label, '');
});

test('normalizeUtxos marks a row selectable only when spendable and safe', () => {
  const rows = normalizeUtxos(UNSPENTS, [], 2);
  assert.deepEqual(rows.map((r) => r.selectable), [true, true, false, false]);
  assert.deepEqual(rows.map((r) => [r.spendable, r.safe]),
    [[true, true], [true, true], [false, true], [true, false]]);
});

test('normalizeUtxos reads exact amounts from decimal strings at 6 decimals', () => {
  const rows = normalizeUtxos([{ txid: T1, vout: 0, address: 'a', amount: '1.5',
    confirmations: 2, spendable: true, solvable: true, safe: true }], [], 6);
  assert.equal(rows[0].units, 1_500_000n);
});

test('normalizeUtxos rejects entries the wallet could not read', () => {
  assert.throws(() => normalizeUtxos([{ vout: 0, address: 'a', amount: 1, spendable: true, safe: true }], [], 2),
    /could not read/);
  assert.throws(() => normalizeUtxos([{ txid: T1, vout: -1, address: 'a', amount: 1, spendable: true, safe: true }], [], 2),
    /could not read/);
  assert.throws(() => normalizeUtxos([{ txid: T1, vout: 0, address: 'a', amount: 1.005, spendable: true, safe: true }], [], 2),
    /decimals/);
});

test('outpointKey identifies an outpoint by txid and vout', () => {
  assert.equal(outpointKey({ txid: T1.toUpperCase(), vout: 7 }), `${T1}:7`);
});

test('lockParams toggles the node lock for exactly one outpoint', () => {
  assert.deepEqual(lockParams({ txid: T1, vout: 0, locked: false }), [false, [{ txid: T1, vout: 0 }]]);
  assert.deepEqual(lockParams({ txid: T2, vout: 3, locked: true }), [true, [{ txid: T2, vout: 3 }]]);
});

test('lockInput calls lockunspent bound to the wallet and returns the node verdict', async () => {
  const rpc = makeRpc({ lockunspent: () => true });
  const verdict = await lockInput(rpc, 'w1', { txid: T1, vout: 0, locked: false });
  assert.equal(verdict, true);
  assert.deepEqual(rpc.calls, [{ method: 'lockunspent', params: [false, [{ txid: T1, vout: 0 }]], opts: { wallet: 'w1' } }]);
});

test('loadInputs batches listunspent and listlockunspent on one wallet-bound call', async () => {
  const rpc = makeRpc({ listunspent: () => UNSPENTS, listlockunspent: () => LOCKED });
  const { rows } = await loadInputs(rpc, profile(2), 'w1');
  assert.deepEqual(rpc.calls, [{
    batch: [{ method: 'listunspent', params: [] }, { method: 'listlockunspent', params: [] }],
    opts: { wallet: 'w1' },
  }]);
  assert.equal(rows.length, 4);
  assert.equal(rows[1].locked, true);
  assert.equal(rows[1].units, 25n);
});

test('loadInputs propagates a failed batch result instead of showing partial data', async () => {
  const rpc = makeRpc({ listunspent: () => { throw new Error('wallet busy'); }, listlockunspent: () => [] });
  await assert.rejects(loadInputs(rpc, profile(2), 'w1'), /wallet busy/);
});

test('loadInputs restores a locked outpoint the node omitted from listunspent', async () => {
  const rpc = makeRpc({
    listunspent: () => withoutT2(),
    listlockunspent: () => LOCKED,
    gettxout: ([txid, vout]) => {
      assert.deepEqual([txid, vout], [T2, 3]);
      return { confirmations: 7, value: '0.25', scriptPubKey: { hex: NATIVE_POLICY_SCRIPT } };
    },
  });
  const { rows } = await loadInputs(rpc, nativeProfile(), 'w1');
  assert.deepEqual(rpc.calls[0], {
    batch: [{ method: 'listunspent', params: [] }, { method: 'listlockunspent', params: [] }],
    opts: { wallet: 'w1' },
  });
  // Enrichment is node-level: no wallet binding on the gettxout batch.
  assert.deepEqual(rpc.calls[1], { batch: [{ method: 'gettxout', params: [T2, 3] }] });
  assert.equal(rpc.calls.length, 2);
  const lockedRow = rows.find((r) => r.txid === T2);
  assert.equal(lockedRow.locked, true);
  assert.equal(lockedRow.selectable, false);
  assert.equal(lockedRow.units, 250_000n);
  assert.equal(lockedRow.confirmations, 7);
  assert.equal(lockedRow.address, encode('rxpi', hexToBytes(NATIVE_ROOT)));
  assert.equal(lockedRow.label, '');
});

test('loadInputs keeps a listed locked row without a gettxout round trip', async () => {
  const rpc = makeRpc({ listunspent: () => UNSPENTS, listlockunspent: () => LOCKED });
  const { rows } = await loadInputs(rpc, profile(2), 'w1');
  assert.equal(rpc.calls.length, 1);
  const lockedRow = rows.find((r) => r.txid === T2);
  assert.equal(lockedRow.locked, true);
  assert.equal(lockedRow.units, 25n);
});

test('loadInputs renders a spent locked outpoint with an unknown amount instead of throwing', async () => {
  const rpc = makeRpc({
    listunspent: () => withoutT2(),
    listlockunspent: () => LOCKED,
    gettxout: () => null,
  });
  const { rows } = await loadInputs(rpc, nativeProfile(), 'w1');
  const lockedRow = rows.find((r) => r.txid === T2);
  assert.equal(lockedRow.units, null);
  assert.equal(lockedRow.locked, true);
  assert.equal(lockedRow.selectable, false);
  assert.equal(lockedRow.confirmations, 0);
  assert.equal(lockedRow.address, `${T2.slice(0, 10)}…${T2.slice(-10)}:3`);
});

test('loadInputs shows the truncated outpoint when the locked script cannot be parsed', async () => {
  const rpc = makeRpc({
    listunspent: () => withoutT2(),
    listlockunspent: () => LOCKED,
    gettxout: () => ({ confirmations: 2, value: '0.25', scriptPubKey: { hex: '76a9140088ac' } }),
  });
  const { rows } = await loadInputs(rpc, nativeProfile(), 'w1');
  const lockedRow = rows.find((r) => r.txid === T2);
  assert.equal(lockedRow.address, `${T2.slice(0, 10)}…${T2.slice(-10)}:3`);
  assert.equal(lockedRow.units, 250_000n);
});

test('loadInputs never encodes an address for a locked row on a legacy profile', async () => {
  const rpc = makeRpc({
    listunspent: () => withoutT2(),
    listlockunspent: () => LOCKED,
    gettxout: () => ({ confirmations: 2, value: '0.25', scriptPubKey: { hex: NATIVE_POLICY_SCRIPT } }),
  });
  const { rows } = await loadInputs(rpc, profile(2), 'w1');
  const lockedRow = rows.find((r) => r.txid === T2);
  assert.equal(lockedRow.address, `${T2.slice(0, 10)}…${T2.slice(-10)}:3`);
});

test('loadInputs treats a failed gettxout enrichment like a spent outpoint', async () => {
  const rpc = makeRpc({
    listunspent: () => withoutT2(),
    listlockunspent: () => LOCKED,
    gettxout: () => { throw new Error('node busy'); },
  });
  const { rows } = await loadInputs(rpc, nativeProfile(), 'w1');
  const lockedRow = rows.find((r) => r.txid === T2);
  assert.equal(lockedRow.units, null);
  assert.equal(lockedRow.locked, true);
  assert.equal(lockedRow.selectable, false);
});

const INPUTS = [{ txid: T1, vout: 0 }, { txid: T2, vout: 3 }];
const OUTPUTS = [
  { address: 'ecregtest:qqone', units: 100n, subtractFee: false },
  { address: 'ecregtest:qqtwo', units: 50n, subtractFee: true },
];

test('fundedPsbtParams builds the exact walletcreatefundedpsbt arguments with change address', () => {
  assert.deepEqual(
    fundedPsbtParams(INPUTS, OUTPUTS, 2, 'ecregtest:qrchange'),
    [
      [{ txid: T1, vout: 0 }, { txid: T2, vout: 3 }],
      [{ 'ecregtest:qqone': '1.00' }, { 'ecregtest:qqtwo': '0.50' }],
      0,
      { subtractFeeFromOutputs: [1], changeAddress: 'ecregtest:qrchange' },
    ],
  );
});

test('fundedPsbtParams omits the change address when none was set', () => {
  const [, , , opts] = fundedPsbtParams(INPUTS, OUTPUTS, 2, '');
  assert.deepEqual(opts, { subtractFeeFromOutputs: [1] });
  assert.equal('changeAddress' in opts, false);
});

test('fundedPsbtParams formats decimal-string amounts at 6 decimals', () => {
  const [, outputs] = fundedPsbtParams(INPUTS, [{ address: 'a', units: 1_500_000n, subtractFee: false }], 6, '');
  assert.deepEqual(outputs, [{ a: '1.500000' }]);
});

test('fundedPsbtParams refuses an empty selection', () => {
  assert.throws(() => fundedPsbtParams([], OUTPUTS, 2, ''), /selected inputs list is empty/);
});

test('sendOptions builds the exact snake_case send options with subtract-fee indices', () => {
  assert.deepEqual(
    sendOptions(INPUTS, OUTPUTS, 'ecregtest:qrchange'),
    {
      inputs: [{ txid: T1, vout: 0 }, { txid: T2, vout: 3 }],
      change_address: 'ecregtest:qrchange',
      subtract_fee_from_outputs: [1],
    },
  );
});

test('sendOptions omits change_address without one and reports no subtract-fee outputs', () => {
  const options = sendOptions(INPUTS, [{ address: 'a', units: 10n, subtractFee: false }], '');
  assert.deepEqual(options, { inputs: [{ txid: T1, vout: 0 }, { txid: T2, vout: 3 }], subtract_fee_from_outputs: [] });
  assert.equal('change_address' in options, false);
});

test('sendOptions refuses an empty selection', () => {
  assert.throws(() => sendOptions([], OUTPUTS, ''), /selected inputs list is empty/);
});
