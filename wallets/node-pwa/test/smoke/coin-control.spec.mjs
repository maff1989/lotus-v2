// Coin control proof against an isolated regtest node: the drawer lists real
// UTXOs, its lock toggles drive the node's memory-only lock state, and a native
// payment funded by the wallet avoids the locked outpoint.
// LOTUSD=/path/to/lotusd npm run smoke -- coin-control.spec.mjs
import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startNode } from './regtest.mjs';
import { createDevServer } from '../../tools/devserver.mjs';
import { formatAmount, fromRpc } from '../../src/lib/amount.js';

const binary = process.env.LOTUSD;
const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));

test.skip(!binary, 'set LOTUSD=/path/to/lotusd to run the coin control smoke test');

test('the drawer locks an input and native funding spends other inputs', async ({ page }) => {
  // Plain regtest: the lock proof does not need the launch-rule fee regime,
  // which the pinned node predates.
  const node = await startNode(binary, { extraArgs: ['-networkactive=0'] });
  let server;
  try {
    expect(await node.rpc('getconnectioncount')).toBe(0);
    const config = await node.rpc('getchainconfig');
    expect(config.wallet?.native_sending?.available, 'the node must advertise native wallet sending').toBe(true);
    const decimals = config.currency.rpcdecimals;
    await node.rpc('createwallet', ['coin-control']);
    await node.rpc('createwallet', ['coin-control-recipient']);
    const miningAddress = await node.rpc('getnewaddress', ['mining', 'native'], 'coin-control');
    const recipient = await node.rpc('getnewaddress', ['recipient', 'native'], 'coin-control-recipient');
    // 201 blocks: the first ~101 coinbases are mature inputs, the rest keep an
    // immature balance the drawer must show as a footnote.
    await node.rpc('generatetoaddress', [201, miningAddress]);

    ({ server } = createDevServer({ root: sourceRoot, rpcUrl: node.rpcUrl, auth: 'proxy', cookieFile: node.cookieFile }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR/.test(m.text())) errors.push(m.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/wallet/#/send?w=coin-control`);

    await page.getByTestId('open-inputs').click();
    const drawer = page.getByRole('dialog', { name: 'Select inputs' });
    await expect(drawer).toBeVisible();
    // The native path offers lock toggles only; funding is the wallet's job.
    await expect(page.getByTestId('utxo-select')).toHaveCount(0);
    await expect(page.getByTestId('change-address')).toHaveCount(0);
    await expect(page.getByTestId('coin-control-note')).toContainText('confirmed inputs automatically');
    await expect(page.getByTestId('immature-footnote')).toBeVisible();

    const unspent = await node.rpc('listunspent', [], 'coin-control');
    expect(unspent.length, 'matured mining left several inputs').toBeGreaterThan(1);
    const target = { txid: unspent[0].txid, vout: unspent[0].vout };
    const knownTxids = unspent.map((u) => u.txid);

    const lock = page.getByTestId('utxo-lock').first();
    await lock.click();
    // This daemon omits the locked outpoint from listunspent; the drawer
    // restores it from the lock list, so it stays visible as the last row.
    const lockedRow = page.getByTestId('utxo-row').last();
    await expect(lockedRow).toBeVisible();
    await expect(lockedRow.getByTestId('utxo-lock')).toHaveAttribute('aria-pressed', 'true');
    expect(await node.rpc('listlockunspent', [], 'coin-control')).toEqual([target]);

    // Unlocked, the row is a plain listunspent entry again, at its own position.
    await lockedRow.getByTestId('utxo-lock').click();
    const restored = page.getByTestId('utxo-row').first();
    await expect(restored).toContainText(unspent[0].address);
    await expect(restored.getByTestId('utxo-lock')).toHaveAttribute('aria-pressed', 'false');
    expect(await node.rpc('listlockunspent', [], 'coin-control')).toEqual([]);

    await page.getByTestId('utxo-lock').first().click();
    await expect(page.getByTestId('utxo-row').last().getByTestId('utxo-lock')).toHaveAttribute('aria-pressed', 'true');
    expect(await node.rpc('listlockunspent', [], 'coin-control')).toEqual([target]);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(drawer).toHaveCount(0);

    const balances = await node.rpc('getbalances', [], 'coin-control');
    const amount = formatAmount(fromRpc(balances.mine.trusted, decimals) / 10n, decimals);
    await page.getByLabel('Pay to').fill(recipient);
    await expect(page.locator('.address-status')).toHaveText('✓ valid');
    await page.getByLabel(/^Amount/).fill(amount);
    await page.getByRole('button', { name: 'Review' }).click();
    await expect(page.getByRole('dialog', { name: 'Confirm payment' })).toBeVisible();
    await page.getByTestId('confirm-send').click();
    const txid = (await page.getByTestId('sent-txid').textContent()).trim();
    expect(txid).toMatch(/^[0-9a-f]{64}$/);

    // The funded payment references wallet inputs, but never the locked one.
    // Both byte orders are checked in case the decoder prints hashes reversed.
    const reverseHex = (h) => Buffer.from(h, 'hex').reverse().toString('hex');
    const hex = await node.rpc('getrawtransaction', [txid]);
    const decoded = await node.rpc('decoderawtransaction', [hex]);
    const wire = JSON.stringify(decoded);
    expect(knownTxids.some((spentTxid) => wire.includes(spentTxid) || wire.includes(reverseHex(spentTxid))),
      'the payment references wallet inputs').toBe(true);
    expect(wire.includes(target.txid) || wire.includes(reverseHex(target.txid)),
      'the locked outpoint stays unspent').toBe(false);
    expect(errors).toEqual([]);
  } finally {
    try {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      await node.stop();
      if (!process.env.NODE_PWA_SMOKE_KEEP) rmSync(node.datadir, { recursive: true, force: true });
    }
  }
});
