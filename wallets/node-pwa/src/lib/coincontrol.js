// Coin control: turn listunspent into drawer rows, toggle memory-only node
// locks (lockunspent/listlockunspent), and build the explicit-input parameters
// for the legacy fee preview (walletcreatefundedpsbt) and the send RPC.
// Rows preserve the node's listunspent order; a row is selectable only when
// the node reports it spendable and safe.

import { fromRpc, toRpc } from './amount.js';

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

/**
 * One wallet-bound batch of the two lists the drawer needs.
 * @param {{batch(calls: Array<[string, any[]?]>, opts?: any): Promise<any[]>}} rpc
 * @param {{decimals: number}} profile
 * @param {string|null} wallet
 * @returns {Promise<{rows: ReturnType<normalizeUtxos>}>}
 */
export async function loadInputs(rpc, profile, wallet) {
  const [unspent, locked] = await rpc.batch([['listunspent'], ['listlockunspent']], { wallet });
  for (const result of [unspent, locked]) if (result instanceof Error) throw result;
  return { rows: normalizeUtxos(unspent, locked, profile.decimals) };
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
