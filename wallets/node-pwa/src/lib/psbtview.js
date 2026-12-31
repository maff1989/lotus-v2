// PSBT view: pure logic for reading the node's PSBT responses and building
// the exact parameters for the decode / analyze / process / finalize /
// broadcast chain. The node auto-dispatches by magic: decodepsbt,
// walletprocesspsbt, finalizepsbt and friends accept either an inherited
// (BIP174 base64) document or a native Lotus document, and the response shape
// tells the caller which one it was. analyzepsbt is inherited-format only,
// so it must only be offered for documents whose decode came back legacy.
// Hash strings are displayed exactly as the node returns them.

import { fromRpc } from './amount.js';

const BASE64 = /^[A-Za-z0-9+/]*={0,3}$/;

/** Strip the whitespace a paste or file read may carry around or inside a base64 document. */
export function cleanPsbtText(text) {
  return String(text ?? '').replace(/\s+/g, '');
}

/**
 * Client-side shape check before an RPC round trip. The node stays the
 * authority on whether the bytes decode; this only catches obvious slips.
 * @returns {{psbt: string, error: string|null}} error is a short field hint
 */
export function validatePsbtText(text) {
  const psbt = cleanPsbtText(text);
  if (psbt === '') return { psbt: '', error: 'enter a PSBT' };
  if (!BASE64.test(psbt)) return { psbt: '', error: 'this does not look like a base64 PSBT' };
  return { psbt, error: null };
}

/**
 * Which kind of document the decodepsbt reply describes.
 * @returns {'native'|'legacy'|null} null when the reply is not a readable decode result
 */
export function classifyDecode(decoded) {
  if (!decoded || typeof decoded !== 'object' || typeof decoded.tx !== 'object' || decoded.tx === null) return null;
  if (Number.isFinite(decoded.psbt_version) || typeof decoded.chain_id === 'string') return 'native';
  return 'legacy';
}

function countKeys(map) {
  return map && typeof map === 'object' ? Object.keys(map).length : 0;
}

/**
 * Best-effort exact amount: base units when the node's figure fits the
 * currency's precision, otherwise the raw value so it still displays as data.
 * @returns {bigint|string}
 */
function exactUnits(value, decimals) {
  try {
    return fromRpc(value, decimals);
  } catch {
    return String(value);
  }
}

/**
 * Readable model of a legacy decodepsbt reply: outpoints, addresses, amounts,
 * fee, and per-input signing notes (partial signatures, sighash, redeem
 * script, derivation data). Amounts convert through the profile's decimals.
 * @param {any} decoded decodepsbt result of a legacy document
 * @param {number} decimals
 */
export function legacySummary(decoded, decimals) {
  const tx = decoded?.tx ?? {};
  return {
    kind: 'legacy',
    txid: typeof tx.txid === 'string' ? tx.txid : null,
    version: tx.version,
    locktime: tx.locktime,
    fee: decoded?.fee !== undefined && decoded?.fee !== null ? exactUnits(decoded.fee, decimals) : null,
    inputs: (Array.isArray(tx.vin) ? tx.vin : []).map((vin, i) => {
      const extra = Array.isArray(decoded?.inputs) ? decoded.inputs[i] ?? {} : {};
      return {
        outpoint: `${vin.txid}:${vin.vout}`,
        sequence: vin.sequence,
        coinbase: typeof vin.coinbase === 'string',
        partialSignatures: countKeys(extra.partial_signatures),
        sighash: typeof extra.sighash === 'number' ? extra.sighash : null,
        redeemScript: typeof extra.redeem_script === 'string' ? extra.redeem_script : null,
        hdKeypaths: countKeys(extra.hd_keypaths),
        finalWitness: extra.final_scriptwitness !== undefined,
        finalScriptSig: extra.final_scriptsig !== undefined,
      };
    }),
    outputs: (Array.isArray(tx.vout) ? tx.vout : []).map((out) => ({
      n: out.n,
      value: exactUnits(out.value, decimals),
      addresses: Array.isArray(out.scriptPubKey?.addresses) ? out.scriptPubKey.addresses : [],
      type: typeof out.scriptPubKey?.type === 'string' ? out.scriptPubKey.type : null,
      reqSigs: Number.isFinite(out.scriptPubKey?.reqSigs) ? out.scriptPubKey.reqSigs : null,
    })),
  };
}

/**
 * Readable model of a native decodepsbt reply. Amounts are the template's
 * exact atom counts; token and state fields are shown as data when present.
 * Hash strings are never reordered.
 * @param {any} decoded decodepsbt result of a native document
 */
export function nativeSummary(decoded) {
  const tx = decoded?.tx ?? {};
  return {
    kind: 'native',
    psbtVersion: decoded?.psbt_version,
    chainId: typeof decoded?.chain_id === 'string' ? decoded.chain_id : null,
    txid: typeof tx.txid === 'string' ? tx.txid : null,
    version: tx.version,
    lock: typeof tx.lock === 'string' ? tx.lock : null,
    fee: null, // native decodepsbt carries no fee at this pin
    inputs: (Array.isArray(tx.vin) ? tx.vin : []).map((vin) => ({
      outpoint: `${vin.txid}:${vin.vout}`,
      sequence: vin.sequence,
      pathIndex: vin.path_index,
      witnessCount: Array.isArray(vin.witnesses) ? vin.witnesses.length : 0,
    })),
    outputs: (Array.isArray(tx.vout) ? tx.vout : []).map((out) => ({
      atoms: BigInt(out.value_atoms),
      flags: out.flags,
      tokenId: typeof out.token_id === 'string' ? out.token_id : null,
      stateRoot: typeof out.state_root === 'string' ? out.state_root : null,
      branchCount: Array.isArray(out.branches) ? out.branches.length : 0,
      pathCount: Array.isArray(out.paths) ? out.paths.length : 0,
    })),
  };
}

/**
 * Readable model of an analyzepsbt reply (legacy documents only): the next
 * role, per-input UTXO/final state, and missing-piece counts.
 * @param {any} result analyzepsbt result
 * @param {number} decimals
 */
export function analyzeSummary(result, decimals) {
  return {
    next: typeof result?.next === 'string' ? result.next : null,
    error: typeof result?.error === 'string' ? result.error : null,
    estimatedVsize: Number.isFinite(result?.estimated_vsize) ? result.estimated_vsize : null,
    estimatedFeerate: Number.isFinite(result?.estimated_feerate) ? result.estimated_feerate : null,
    fee: result?.fee !== undefined && result?.fee !== null ? exactUnits(result.fee, decimals) : null,
    inputs: (Array.isArray(result?.inputs) ? result.inputs : []).map((input) => ({
      hasUtxo: input.has_utxo === true,
      isFinal: input.is_final === true,
      next: typeof input.next === 'string' ? input.next : null,
      missing: {
        pubkeys: Array.isArray(input.missing?.pubkeys) ? input.missing.pubkeys.length : 0,
        signatures: Array.isArray(input.missing?.signatures) ? input.missing.signatures.length : 0,
        redeemScript: input.missing?.redeemscript !== undefined && input.missing?.redeemscript !== null ? 1 : 0,
      },
    })),
  };
}

/**
 * Model of a walletprocesspsbt reply. Native replies carry a signed-slot
 * count and, when signing is incomplete, an error string.
 * @param {any} result
 */
export function processOutcome(result) {
  return {
    psbt: typeof result?.psbt === 'string' && result.psbt ? result.psbt : null,
    complete: result?.complete === true,
    signedSlots: Number.isFinite(result?.signed_slots) ? result.signed_slots : null,
    error: typeof result?.error === 'string' ? result.error : null,
  };
}

/**
 * Model of a finalizepsbt reply. The extracted wire hex is only present when
 * the document is complete.
 * @param {any} result
 */
export function finalizeOutcome(result) {
  return {
    psbt: typeof result?.psbt === 'string' && result.psbt ? result.psbt : null,
    hex: typeof result?.hex === 'string' && result.hex ? result.hex : null,
    complete: result?.complete === true,
    error: typeof result?.error === 'string' ? result.error : null,
  };
}

// ---- exact RPC parameter arrays -------------------------------------------
// The sighash parameter stays off: the node's default governs both formats,
// and offering native-authorization scopes here is out of scope for this view.

export const decodeParams = (psbt) => [psbt];
export const analyzeParams = (psbt) => [psbt];
export const processParams = (psbt) => [psbt, true];
export const finalizeParams = (psbt, extract = true) => [psbt, extract];
export const broadcastParams = (hex) => [hex];

// ---- wallet-bound calls -----------------------------------------------------
// decodepsbt/analyzepsbt/finalizepsbt/sendrawtransaction are node-level;
// walletprocesspsbt binds to one wallet, like coincontrol's lockInput.

export async function decodePsbt(rpc, psbt) {
  return rpc.call('decodepsbt', decodeParams(psbt));
}

export async function analyzePsbt(rpc, psbt) {
  return rpc.call('analyzepsbt', analyzeParams(psbt));
}

export async function processWithWallet(rpc, wallet, psbt) {
  return rpc.call('walletprocesspsbt', processParams(psbt), { wallet });
}

export async function finalizePsbt(rpc, psbt) {
  return rpc.call('finalizepsbt', finalizeParams(psbt));
}

export async function broadcastHex(rpc, hex) {
  return rpc.call('sendrawtransaction', broadcastParams(hex));
}
