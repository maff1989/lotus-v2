// PSBT view proof against an isolated regtest node: a funded native PSBT is
// pasted into the view, decoded, processed with the wallet, finalized,
// broadcast, and the transaction shows up in the node and the transaction
// list. A legacy document is pasted and goes through decode and analyze.
// LOTUSD=/path/to/lotusd npm run smoke -- psbt-view.spec.mjs
import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startNode } from './regtest.mjs';
import { createDevServer } from '../../tools/devserver.mjs';

const binary = process.env.LOTUSD;
const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));

test.skip(!binary, 'set LOTUSD=/path/to/lotusd to run the PSBT view smoke test');

test('the view decodes, signs, finalizes and broadcasts a native PSBT, and reads a legacy document', async ({ page }) => {
  // Plain regtest: the pinned node predates the launch-rule fee regime.
  const node = await startNode(binary, { extraArgs: ['-networkactive=0'] });
  let server;
  try {
    await node.rpc('createwallet', ['psbt-view']);
    await node.rpc('createwallet', ['psbt-recipient']);
    const miningAddress = await node.rpc('getnewaddress', ['mining', 'native'], 'psbt-view');
    await node.rpc('generatetoaddress', [201, miningAddress]);
    const recipient = await node.rpc('getnewaddress', ['recipient', 'native'], 'psbt-recipient');
    const funded = await node.rpc('walletcreatefundednativepsbt', [[{ [recipient]: 1.5 }], []], 'psbt-view');
    expect(typeof funded.psbt, 'the node funded a native PSBT').toBe('string');

    // Legacy documents cannot be funded on this chain (coinbase payouts are
    // native-only), so the legacy case is an updater-phase document with a
    // fabricated outpoint, exactly what an external tool would hand over.
    const legacyDest = await node.rpc('getnewaddress', ['dest', 'legacy'], 'psbt-view');
    const raw = await node.rpc('createrawtransaction', [[{ txid: '11'.repeat(32), vout: 0 }], { [legacyDest]: 1 }], 'psbt-view');
    const legacyPsbt = await node.rpc('converttopsbt', [raw]);

    ({ server } = createDevServer({ root: sourceRoot, rpcUrl: node.rpcUrl, auth: 'proxy', cookieFile: node.cookieFile }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_CONNECTION_REFUSED|net::ERR/.test(m.text())) errors.push(m.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/wallet/#/psbt?w=psbt-view`);

    // Native round trip: decode → process → finalize → broadcast.
    await page.getByTestId('psbt-input').fill(funded.psbt);
    await page.getByTestId('decode-psbt').click();
    await expect(page.getByTestId('psbt-format')).toHaveText('Lotus PSBT');
    await expect(page.getByTestId('psbt-output-row').first()).toContainText('1.50');
    await expect(page.getByTestId('analyze-psbt')).toHaveCount(0);

    await page.getByTestId('process-psbt').click();
    await expect(page.getByTestId('psbt-process-result')).toContainText('Signed');
    await page.getByTestId('finalize-psbt').click();
    await expect(page.getByTestId('psbt-finalize-result')).toContainText('Ready to broadcast');
    await page.getByTestId('broadcast-psbt').click();
    const txid = (await page.getByTestId('psbt-txid').textContent()).trim();
    expect(txid).toMatch(/^[0-9a-f]{64}$/);

    // The node has the transaction, and the wallet's list shows it as the
    // newest sent entry; its detail view carries the transaction ID.
    const known = await node.rpc('gettransaction', [txid], 'psbt-view');
    expect(known.txid).toBe(txid);
    await page.goto(`http://127.0.0.1:${server.address().port}/wallet/#/transactions?w=psbt-view`);
    const firstRow = page.locator('[data-testid="tx-table"] tbody tr').first();
    await expect(firstRow).toContainText('sent');
    await expect(firstRow).toContainText('-1.50');
    await firstRow.click();
    await expect(page.getByTestId('tx-detail')).toContainText(txid);

    // Legacy path: decode and analyze, no process step offered by the result.
    await page.goto(`http://127.0.0.1:${server.address().port}/wallet/#/psbt?w=psbt-view`);
    await page.getByTestId('psbt-input').fill(legacyPsbt);
    await page.getByTestId('decode-psbt').click();
    await expect(page.getByTestId('psbt-format')).toHaveText('Legacy PSBT');
    await expect(page.getByTestId('psbt-output-row').first()).toContainText(legacyDest);
    await page.getByTestId('analyze-psbt').click();
    await expect(page.getByTestId('psbt-analysis')).toContainText('updater');
    await expect(page.getByTestId('psbt-analysis-input').first()).toContainText('UTXO missing');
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
