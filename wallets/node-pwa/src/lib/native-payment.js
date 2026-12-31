import { fromRpc } from './amount.js';
import { lotusRpcHashOrder } from './lotus-rpc-hash.js';
import { bytesToHex, hexToBytes } from './mining-hashes.js';
import { encode } from './xpiaddr.js';

const HASH_HEX = /^[0-9a-f]{64}$/;

/** Plain single-branch keyhash payment script: the 32-byte root sits at byte 10. */
export const ADDRESS_POLICY = /^00(?:00){8}01([0-9a-f]{64})010100$/;
const MAX_OUTPUT_ATOMS = 1n << 62n;

function rpcHashToRawHex(hex, rpcHashOrder) {
  if (rpcHashOrder === 'digest') return hex;
  return bytesToHex(hexToBytes(hex).reverse());
}

function reverseHex(hex) {
  return bytesToHex(hexToBytes(hex).reverse());
}

/**
 * When the node advertises an RPC hash order, it is used strictly. Otherwise
 * the order is calibrated from the review itself: the recipients' scriptPubKey
 * roots are raw, so whichever interpretation (direct or byte-reversed) matches
 * the funded branches is the node's convention. Nodes at different pins return
 * decodepsbt branches in different orders and older ones do not advertise it.
 */
function resolveRpcHashOrder(branches, expectedRoots, advertisedOrder) {
  if (advertisedOrder !== undefined) return lotusRpcHashOrder(advertisedOrder);
  for (const branch of branches) {
    if (typeof branch !== 'string' || !HASH_HEX.test(branch)) continue;
    if (expectedRoots.includes(branch)) return 'digest';
    if (expectedRoots.includes(reverseHex(branch))) return 'reversed';
  }
  return lotusRpcHashOrder();
}

function plainOutput(output, rpcHashOrder) {
  if (output?.flags !== 0 || !Array.isArray(output.branches) || output.branches.length !== 1 ||
      typeof output.branches[0] !== 'string' || !HASH_HEX.test(output.branches[0]) ||
      !Array.isArray(output.paths) || output.paths.length !== 1 ||
      !Array.isArray(output.paths[0]) || output.paths[0].length !== 1 || output.paths[0][0] !== 0 ||
      typeof output.value_atoms !== 'string' || !/^[1-9][0-9]{0,18}$/.test(output.value_atoms)) {
    throw new Error('The wallet returned a payment output that could not be verified.');
  }
  const atoms = BigInt(output.value_atoms);
  if (atoms > MAX_OUTPUT_ATOMS) throw new Error('The wallet returned an invalid payment amount.');
  const rpcRoot = output.branches[0];
  return { atoms, root: rpcHashToRawHex(rpcRoot, rpcHashOrder), rpcRoot };
}

export async function reviewNativePayment(rpc, profile, wallet, funded, recipients) {
  const { tx, chain_id: chainId } = await rpc.call('decodepsbt', [funded.psbt]) ?? {};
  if (chainId !== profile.network.chainid || tx?.version !== 7 ||
      typeof tx.txid !== 'string' || !HASH_HEX.test(tx.txid)) {
    throw new Error('The node could not verify the payment on this network.');
  }

  const change = funded.changepos === recipients.length;
  if ((!change && funded.changepos !== -1) || !Array.isArray(tx.vout) ||
      tx.vout.length !== recipients.length + Number(change)) {
    throw new Error('The wallet returned an unexpected number of payment outputs.');
  }
  const expectedRoots = recipients.map((recipient) => ADDRESS_POLICY.exec(recipient.nativePolicy)?.[1]);
  const rpcHashOrder = resolveRpcHashOrder(
    tx.vout.slice(0, recipients.length).map((output) => output?.branches?.[0]),
    expectedRoots.filter((root) => typeof root === 'string'),
    profile.network.rpcGenesisByteOrder,
  );
  const outputs = tx.vout.map((output) => plainOutput(output, rpcHashOrder));
  for (const [index, recipient] of recipients.entries()) {
    const expectedRoot = expectedRoots[index];
    if (outputs[index].atoms !== recipient.netUnits || outputs[index].root !== expectedRoot) {
      throw new Error('The wallet prepared a different recipient or amount.');
    }
  }
  if (change) {
    const { root, rpcRoot } = outputs.at(-1);
    const address = encode(profile.address.nativeHrp, hexToBytes(root));
    const owner = await rpc.call('getaddressinfo', [address], { wallet });
    if (owner?.native !== true || owner.root !== rpcRoot || owner.known_policy !== true || owner.ismine !== true) {
      throw new Error('The wallet could not verify that the change belongs to it.');
    }
  }
  return { txid: tx.txid, outputs };
}

function outputScript({ atoms, root }) {
  // The decoder's script for a plain native output includes its exact value,
  // single branch root, and the one path spending that branch.
  const value = new Uint8Array(8);
  new DataView(value.buffer).setBigUint64(0, atoms, true);
  return `00${bytesToHex(value)}01${root}010100`;
}

export async function verifyFinalNativePayment(rpc, wire, decimals, review) {
  const tx = await rpc.call('decoderawtransaction', [wire]);
  if (tx?.version !== 7 || tx.txid !== review.txid ||
      !Array.isArray(tx.vout) || tx.vout.length !== review.outputs.length ||
      !review.outputs.every((expected, index) => {
        const output = tx.vout[index];
        return output?.n === index && fromRpc(output.value, decimals) === expected.atoms &&
          output.scriptPubKey?.hex === outputScript(expected);
      })) {
    throw new Error('The signed payment does not match the reviewed payment.');
  }
}
