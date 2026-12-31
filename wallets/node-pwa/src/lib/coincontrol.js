// Coin control: turn listunspent into drawer rows, toggle memory-only node
// locks (lockunspent/listlockunspent), and build the explicit-input parameters
// for the legacy fee preview (walletcreatefundedpsbt) and the send RPC.
// Rows preserve the node's listunspent order; a row is selectable only when
// the node reports it spendable and safe. This daemon omits locked outpoints
// from listunspent, so locked rows are restored from the lock list and
// enriched with node-level gettxout data.

import { fromRpc, toRpc } from './amount.js';
import { ADDRESS_POLICY } from './native-payment.js';
import { hexToBytes } from './mining-hashes.js';
import { encode } from './xpiaddr.js';

function outpointOf(entry) {
  if (typeof entry?.txid !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.txid) ||
      !Number.isSafeInteger(entry.vout) || entry.vout < 0) {
    throw new Error('The node returned an input the wallet could not read.');
  }
  return { txid: entry.txid.toLowerCase(), vout: entry.vout };
}

/**
 * Stable string identity of an outpoint, used for selection state.
 * @param {{txid: string, vout: number}} outpoint
 */
export function outpointKey({ txid, vout }) {
  return `${String(txid).toLowerCase()}:${vout}`;
}

/**
 * Normalize listunspent entries into drawer rows with BigInt amounts and the
 * node's lock state applied. Order follows the node's listunspent order.
 * @param {Array<{txid: string, vout: number, address?: string, label?: string,
 *                amount: number|string|import('./json.js').Decimal, confirmations?: number,
 *                spendable?: boolean, safe?: boolean}>} unspents
 * @param {Array<{txid: string, vout: number}>} lockedOutpoints
 * @param {number} decimals
 * @returns {Array<{txid: string, vout: number, address: string, label: string,
 *                  units: bigint, confirmations: number, spendable: boolean,
 *                  safe: boolean, locked: boolean, selectable: boolean}>}
 */
export function normalizeUtxos(unspents, lockedOutpoints, decimals) {
  if (!Array.isArray(unspents) || !Array.isArray(lockedOutpoints)) {
    throw new Error('The node returned an input list the wallet could not read.');
  }
  const locked = new Set(lockedOutpoints.map(outpointKey));
  return unspents.map((entry) => {
    const { txid, vout } = outpointOf(entry);
    return {
      txid, vout,
      address: typeof entry.address === 'string' ? entry.address : '',
      label: typeof entry.label === 'string' ? entry.label : '',
      units: fromRpc(entry.amount, decimals),
      confirmations: Number(entry.confirmations ?? 0),
      spendable: entry.spendable === true,
      safe: entry.safe === true,
      locked: locked.has(outpointKey({ txid, vout })),
      selectable: entry.spendable === true && entry.safe === true,
    };
  });
}

/**
 * lockunspent arguments that toggle one row's memory-only lock. The first
 * argument is the unlock flag: locking an unlocked row passes false, unlocking
 * a locked row passes true.
 * @param {{txid: string, vout: number, locked: boolean}} row
 * @returns {[boolean, Array<{txid: string, vout: number}>]}
 */
export function lockParams(row) {
  return [row.locked, [{ txid: row.txid, vout: row.vout }]];
}

/**
 * Lock or unlock one input on the named wallet.
 * @param {{call(method: string, params?: any[], opts?: any): Promise<any>}} rpc
 * @param {string|null} wallet
 * @param {{txid: string, vout: number, locked: boolean}} row
 * @returns {Promise<boolean>} the node's verdict
 */
export async function lockInput(rpc, wallet, row) {
  return rpc.call('lockunspent', lockParams(row), { wallet });
}

/** Short non-address stand-in for an outpoint whose address cannot be read. */
function shortOutpoint({ txid, vout }) {
  const t = String(txid);
  return `${t.length > 21 ? `${t.slice(0, 10)}…${t.slice(-10)}` : t}:${vout}`;
}

/**
 * Drawer row for a locked outpoint this daemon omitted from listunspent.
 * Amount and confirmations come from node-level gettxout; a spent outpoint
 * (gettxout null, or a failed lookup) keeps the row visible with an unknown
 * amount. The address is decoded from the plain keyhash payment script when
 * possible and never fabricated. Locked rows are never selectable.
 */
function lockedOnlyRow(outpoint, txout, profile) {
  const nativeHrp = profile.address?.nativeHrp ?? null;
  let address = shortOutpoint(outpoint);
  let units = null;
  let confirmations = 0;
  if (txout !== null && txout !== undefined && !(txout instanceof Error)) {
    const root = nativeHrp ? ADDRESS_POLICY.exec(String(txout.scriptPubKey?.hex ?? ''))?.[1] : undefined;
    if (root) {
      try { address = encode(nativeHrp, hexToBytes(root)); } catch { address = shortOutpoint(outpoint); }
    }
    try { units = fromRpc(txout.value, profile.decimals); } catch { units = null; }
    confirmations = Number(txout.confirmations ?? 0);
  }
  return {
    txid: outpoint.txid, vout: outpoint.vout,
    address, label: '',
    units,
    confirmations,
    spendable: false, safe: false,
    locked: true, selectable: false,
  };
}

/**
 * One wallet-bound batch of the two lists the drawer needs, plus node-level
 * gettxout enrichment for locked outpoints this daemon omitted from listunspent.
 * @param {{batch(calls: Array<[string, any[]?]>, opts?: any): Promise<any[]>}} rpc
 * @param {{decimals: number, address?: {nativeHrp?: string|null}}} profile
 * @param {string|null} wallet
 * @returns {Promise<{rows: Array<ReturnType<normalizeUtxos>[number] |
 *                    {txid: string, vout: number, address: string, label: string,
 *                     units: bigint|null, confirmations: number, spendable: boolean,
 *                     safe: boolean, locked: true, selectable: false}>}>}
 */
export async function loadInputs(rpc, profile, wallet) {
  const [unspent, locked] = await rpc.batch([['listunspent'], ['listlockunspent']], { wallet });
  for (const result of [unspent, locked]) if (result instanceof Error) throw result;
  const rows = normalizeUtxos(unspent, locked, profile.decimals);
  const listed = new Set(rows.map(outpointKey));
  const missing = locked.filter((o) => !listed.has(outpointKey(o)));
  if (missing.length > 0) {
    const txouts = await rpc.batch(missing.map((o) => ['gettxout', [o.txid, o.vout]]));
    rows.push(...missing.map((o, i) => lockedOnlyRow(o, txouts[i], profile)));
  }
  return { rows };
}

function subtractFeeIndices(outputs) {
  return outputs.flatMap((o, i) => (o.subtractFee ? [i] : []));
}

/**
 * Positional walletcreatefundedpsbt arguments for a reviewed payment funded
 * from exactly the selected inputs. With explicit inputs the node adds no
 * others (add_inputs defaults to false).
 * @param {Array<{txid: string, vout: number}>} inputs
 * @param {Array<{address: string, units: bigint, subtractFee: boolean}>} outputs
 * @param {number} decimals
 * @param {string} changeAddress custom change address, or '' to let the wallet choose
 * @returns {[Array<{txid: string, vout: number}>, Array<Record<string, string>>, number,
 *            {subtractFeeFromOutputs: number[], changeAddress?: string}]}
 */
export function fundedPsbtParams(inputs, outputs, decimals, changeAddress) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('The selected inputs list is empty.');
  }
  return [
    inputs.map(({ txid, vout }) => ({ txid, vout })),
    outputs.map((o) => ({ [o.address]: toRpc(o.units, decimals) })),
    0,
    {
      subtractFeeFromOutputs: subtractFeeIndices(outputs),
      ...(changeAddress ? { changeAddress } : {}),
    },
  ];
}

/**
 * The options object for a `send` call funded from exactly the selected inputs.
 * Option names are snake_case on this daemon's send RPC.
 * @param {Array<{txid: string, vout: number}>} inputs
 * @param {Array<{subtractFee: boolean}>} outputs
 * @param {string} changeAddress custom change address, or '' to let the wallet choose
 * @returns {{inputs: Array<{txid: string, vout: number}>, change_address?: string,
 *            subtract_fee_from_outputs: number[]}}
 */
export function sendOptions(inputs, outputs, changeAddress) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('The selected inputs list is empty.');
  }
  return {
    inputs: inputs.map(({ txid, vout }) => ({ txid, vout })),
    ...(changeAddress ? { change_address: changeAddress } : {}),
    subtract_fee_from_outputs: subtractFeeIndices(outputs),
  };
}
