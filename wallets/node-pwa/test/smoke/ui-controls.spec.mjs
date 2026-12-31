// Component-level browser checks with mocked RPCs; no daemon or wallet data.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDevServer } from '../../tools/devserver.mjs';
import { chainDiscovery } from '../helpers/chain-discovery.mjs';
import { encode, encodeTyped } from '../../src/lib/xpiaddr.js';
import { hexToBytes } from '../../src/lib/mining-hashes.js';
const COMPACT_SIGNATURE = Buffer.from([31, ...new Uint8Array(64).fill(1)]).toString('base64');
const feeVectors = JSON.parse(readFileSync(new URL('../../../../tools/lotus-v2-reference/vectors/fee_vectors.json', import.meta.url), 'utf8'));
expect(feeVectors.schema).toBe('lotus/fee-vectors/11');
const nativeInputWire = feeVectors.vectors.find(row => row.name === 'keyhash-payment-1in-2out').transaction_hex.slice(32, -180);
const PSBT_FIXTURES = {
  native: JSON.parse(readFileSync(new URL('../fixtures/psbt-native.json', import.meta.url), 'utf8')),
  legacy: JSON.parse(readFileSync(new URL('../fixtures/psbt-legacy.json', import.meta.url), 'utf8')),
};

let server;
let base;
test.beforeAll(async () => {
  ({ server } = createDevServer({ root: fileURLToPath(new URL('../../src/', import.meta.url)), rpcUrl: 'http://127.0.0.1:1', auth: 'proxy' }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/wallet/`;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function mount(page, kind, config = {}) {
  await page.route('**/wallet/test.html', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }));
  await page.goto(`${base}test.html`);
  if (config.shell) await page.addStyleTag({ url: `${base}app.css` });
  await page.evaluate(async ({ kind, config, discovery, compactSignature, nativeInputWire, psbtFixtures }) => {
    const { html, render } = await import('/wallet/vendor/htm-preact-standalone.mjs');
    const { ChainAdaptor } = await import('/wallet/lib/chain-adaptor.js');
    const { ChainConfig } = await import('/wallet/lib/chainconfig.js');
    const { WalletsView } = await import('/wallet/views/wallets.js');
    const { StatusBar, Sidebar, TopBar } = await import('/wallet/ui/layout.js');
    const { ReceiveView } = await import('/wallet/views/receive.js');
    const { SendView } = await import('/wallet/views/send.js');
    const { PsbtView } = await import('/wallet/views/psbt.js');
    const { fromRpc, toRpc } = await import('/wallet/lib/amount.js');
    const { bytesToHex, taggedBlake3 } = await import('/wallet/lib/mining-hashes.js');
    const { decodeTyped, encode } = await import('/wallet/lib/xpiaddr.js');
    const { lotusRpcHashOrder } = await import('/wallet/lib/lotus-rpc-hash.js');
    const { MessagesView } = await import('/wallet/views/messages.js');
    const { MiningView } = await import('/wallet/views/mining.js');
    const { RpcError } = await import('/wallet/lib/rpc.js');
    const folders = ['.', '/node/data', '/node/data/wallets', '/safe'];
    const files = new Set(['/safe/taken.dat', '/node/data/wallets/savings/.walletlock']);
    const onDisk = (path) => files.has(path) || folders.includes(path.replace(/\/\.?$/, ''));
    window.calls = [];
    window.walletUtxos = (config.unspents ?? []).map((u) => ({ ...u }));
    window.lockedOutpoints = (config.lockedUtxos ?? []).map((o) => ({ ...o }));
    window.workerStarts = 0; window.workerStops = 0;
    if (config.fakeWorker) {
      Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
      window.Worker = class {
        constructor() { window.workerStarts++; }
        postMessage() {}
        terminate() { window.workerStops++; }
      };
    }
    window.selected = null;
    window.refreshed = 0;
    const discovered = new ChainConfig(discovery);
    const profile = config.disableGpu ? { ...discovered, mining: { supported: false, reason: 'GPU mining is unavailable for this configuration.' } }
      : config.pow ? { ...discovered, mining: { supported: true, descriptor: config.pow } } : discovered;
    const state = { wallets: config.loaded ?? [], wallet: kind === 'wallets' && config.selected !== undefined ? config.selected : kind === 'receive' || kind === 'send' || kind === 'mining' || kind === 'psbt' || (kind === 'messages' && !config.noWallet) ? '' : null, net: { networkactive: true }, profile, balances: config.balances ?? null };
    const txid = config.txid ?? 'aa'.repeat(32);
    const changeRoot = '44'.repeat(32);
    // The node writes branch roots in its RPC hash order; the wire has them raw.
    const rpcRoot = (root) => lotusRpcHashOrder(profile) === 'digest' ? root : root.match(/../g).reverse().join('');
    let templateOutputs;
    let finalized;
    const nativePolicy = (address) => {
      const { type, payload } = decodeTyped(address, profile.address.nativeHrp);
      const leaf = Uint8Array.from([0, 37, 0x7a, 0xba, 0x20, ...payload, 0x92, 0xbb]);
      return bytesToHex(type === 0 ? payload : taggedBlake3('Lotus/branch', leaf));
    };
    const nativeOutput = (root, atoms) => ({ flags: 0, value_atoms: atoms.toString(), branches: [root], paths: [[0]] });
    const script = (root, atoms) => {
      const value = new Uint8Array(8);
      new DataView(value.buffer).setBigUint64(0, BigInt(atoms), true);
      return `00${bytesToHex(value)}01${root}010100`;
    };
    const draw = () => {
      const View = kind === 'wallets' ? WalletsView : kind === 'receive' ? ReceiveView : kind === 'send' ? SendView : kind === 'messages' ? MessagesView : kind === 'mining' ? MiningView : kind === 'psbt' ? PsbtView : StatusBar;
      const body = html`<${View} app=${app} state=${state} />${config.long ? Array.from({ length: 40 }, (_, i) => html`<section class="card"><h2>More wallet content ${i}</h2><p>Scrollable content with accessible controls.</p><button type="button" id=${`content-${i}`}>Content action ${i}</button></section>`) : null}`;
      render(config.shell ? html`<div class="shell"><${Sidebar} app=${app} state=${state} route=${{ view: kind }} /><div class="main-col"><${TopBar} app=${app} state=${state} /><main class="content" tabindex="0" aria-label="Wallet content">${body}</main><${StatusBar} app=${app} state=${state} /></div></div>` : body, document.getElementById('root'));
    };
    const app = {
      auth: { canLogout: false },
      async walletCall(method, params) {
        window.calls.push({ method, params, wallet: state.wallet });
        if (method === 'getnewaddress') {
          window.generatedLabel = params[0];
          return 'ecregtest:qqtestaddress';
        }
        if (method === 'walletcreatefundedpsbt') return { fee: '0.01' };
        if (method === 'sendmany') return txid;
        if (method === 'send') return txid;
        if (method === 'gettransaction') return { fee: '-0.01' };
        if (method === 'listreceivedbyaddress') return window.generatedLabel === undefined ? [] : [{ address: 'ecregtest:qqtestaddress', label: window.generatedLabel, amount: 0, confirmations: 0 }];
      },
      selectWallet(name) { window.selected = name; },
      refresh() { window.refreshed++; draw(); },
      toast(message, kind) { window.toast = { message, kind }; },
      rpc: { async call(method, params, opts) {
        window.calls.push({ method, params, ...(opts ? { wallet: opts.wallet } : {}) });
        if (config.fail && method === config.fail) throw new Error(config.failureMessage ?? 'RPC denied');
        // PSBT view fixtures: real node replies captured from the pinned regtest node.
        if (config.psbtDoc === 'native' && method === 'decodepsbt') return psbtFixtures.native.decode;
        if (config.psbtDoc === 'legacy') {
          if (method === 'decodepsbt') return psbtFixtures.legacy.decode;
          if (method === 'analyzepsbt') return psbtFixtures.legacy.analyze;
          if (method === 'walletprocesspsbt') return { psbt: 'legacy-processed-psbt', complete: false };
          if (method === 'finalizepsbt') return { psbt: 'legacy-final-psbt', complete: false };
        }
        if (config.psbtDoc === 'native') {
          if (method === 'walletprocesspsbt') return config.psbtIncomplete
            ? { psbt: 'incomplete-psbt', complete: false, signed_slots: 0, error: 'some slots lack signatures' }
            : psbtFixtures.native.process;
          if (method === 'finalizepsbt') return psbtFixtures.native.finalize;
        }
        if (method === 'listunspent') {
          // Model this daemon: locked outpoints are omitted from listunspent.
          const locked = new Set(window.lockedOutpoints.map((o) => `${o.txid}:${o.vout}`));
          return window.walletUtxos.filter((u) => !locked.has(`${u.txid}:${u.vout}`));
        }
        if (method === 'listlockunspent') return window.lockedOutpoints;
        if (method === 'gettxout') {
          const [txid, vout] = params;
          const u = window.walletUtxos.find((x) => x.txid === txid && x.vout === vout);
          return u ? { confirmations: u.confirmations, value: u.amount, scriptPubKey: { hex: u.scriptPubKey } } : null;
        }
        if (method === 'lockunspent') {
          const [unlock, outs] = params;
          const key = (o) => `${o.txid}:${o.vout}`;
          const set = new Set(window.lockedOutpoints.map(key));
          for (const o of outs) { if (unlock) set.delete(key(o)); else set.add(key(o)); }
          window.lockedOutpoints = [...set].map((k) => {
            const i = k.lastIndexOf(':');
            return { txid: k.slice(0, i), vout: Number(k.slice(i + 1)) };
          });
          return true;
        }
        if (method === 'validateaddress') {
          const address = params[0];
          return config.native && address.startsWith(profile.address.nativeHrp)
            ? { isvalid: true, address, native: true, scriptPubKey: script(nativePolicy(address), 0n) }
            : { isvalid: true, address };
        }
        if (method === 'walletcreatefundednativepsbt') {
          const recipients = params[0].map((entry, index) => {
            const [address, amount] = Object.entries(entry)[0];
            const atoms = fromRpc(amount, 6) - (params[1].includes(index) ? 10_000n : 0n);
            return nativeOutput(nativePolicy(address), atoms);
          });
          const reportedAmounts = recipients.map(out => toRpc(BigInt(out.value_atoms), 6));
          templateOutputs = config.noChange ? recipients : [...recipients, nativeOutput(changeRoot, 2_000_000n)];
          if (config.changedTemplate === 'amount') templateOutputs[0].value_atoms = '500000';
          if (config.changedTemplate === 'destination') templateOutputs[0].branches[0] = '99'.repeat(32);
          return {
            psbt: 'reviewed-psbt', fee: config.missingFee ? undefined : '0.01',
            changepos: config.unexpectedChange ? 0 : config.noChange ? -1 : recipients.length,
            recipient_amounts: reportedAmounts,
          };
        }
        if (method === 'decodepsbt') return {
          chain_id: profile.network.chainid,
          tx: { version: 7, txid, vout: templateOutputs.map((out) => ({ ...out, branches: out.branches.map(rpcRoot) })) },
        };
        if (method === 'getaddressinfo' && kind === 'send') {
          const address = encode(profile.address.nativeHrp, new Uint8Array(32).fill(0x44));
          return { native: true, root: rpcRoot(changeRoot), known_policy: true, ismine: params[0] === address && !config.foreignChange, spendable: false, ischange: false };
        }
        if (method === 'walletprocesspsbt') return { psbt: 'signed-psbt', complete: !config.incomplete };
        if (method === 'finalizepsbt') {
          const outputs = structuredClone(templateOutputs);
          if (config.changedFinal === 'amount') outputs[0].value_atoms = '500000';
          if (config.changedFinal === 'destination') outputs[0].branches[0] = '99'.repeat(32);
          if (config.changedFinal === 'change') outputs.at(-1).branches[0] = '99'.repeat(32);
          if (config.changedFinal === 'count') outputs.push(nativeOutput('77'.repeat(32), 1n));
          const vout = outputs.map((out, n) => ({
            n, value: toRpc(BigInt(out.value_atoms), 6),
            scriptPubKey: { hex: script(out.branches[0], out.value_atoms) },
            ...(config.nativeOutputFields && { output: {
              flags: out.flags, value: Number(out.value_atoms), has_token: false, is_burn: false,
              has_state: false, branches: out.branches, paths: out.paths,
            } }),
          }));
          const header = new Uint8Array(16);
          header[0] = 7;
          header[12] = 1;
          header[14] = outputs.length;
          const hex = bytesToHex(header) + nativeInputWire + vout.map(out => out.scriptPubKey.hex).join('');
          finalized = { hex, version: 7, txid: config.finalizedTxid ?? txid, vout };
          return { hex, complete: true };
        }
        if (method === 'decoderawtransaction' && params[0] === finalized?.hex) return finalized;
        if (method === 'sendrawtransaction') return config.broadcastTxid ?? txid;
        if (method === 'getrawunsolvedblock') return config.rawTemplate;
        if (method === 'getbestblockhash') return 'ab'.repeat(32);
        if (method === 'getblockchaininfo') return { chain: config.actualChain ?? config.chain ?? 'regtest' };
        if (method === 'generatetoaddress') return Array.from({ length: params[0] }, () => 'ab'.repeat(32));
        if (method === 'getwalletinfo') return config.locked || window.calls.some((c) => c.method === 'encryptwallet') ? { unlocked_until: 0 } : {};
        if (method === 'signmessage') return compactSignature;
        if (method === 'verifymessage') return config.verify !== false;
        if (method === 'listwalletdir') {
          const disk = config.appearsAfterCheck && window.calls.filter((c) => c.method === method).length > 1 ? [''] : (config.disk ?? []);
          return { wallets: disk.map((name) => ({ name })) };
        }
        if (method === 'listwallets') return state.wallets;
        if (config.fail && method === config.fail) throw new Error('RPC denied');
        if (method === 'createwallet' || method === 'loadwallet') {
          state.wallets = [...state.wallets, params[0]];
          return { name: params[0] };
        }
        if (method === 'getrpcinfo') return { logpath: '/node/data/debug.log' };
        if (method === 'backupwallet') { files.add(params[0]); return null; }
        if (method === 'encryptwallet') return 'wallet encrypted';
        if (method === 'restorewallet' && !onDisk(params[1])) throw new RpcError(-8, 'Backup file does not exist', method);
        if (method === 'restorewallet' && params[0].length > 255) throw new RpcError(-1, `filesystem error: cannot remove all: File name too long [/node/data/wallets/${params[0]}]`, method);
        if (method === 'restorewallet') { state.wallets = [...state.wallets, params[0]]; return { name: params[0] }; }
        if (method === 'unloadwallet') { state.wallets = state.wallets.filter((w) => w !== params[0]); return {}; }
        if (method === 'setnetworkactive') state.net = { ...state.net, networkactive: params[0] };
      },
        // Same contract as the real client's batch: one logical call per entry,
        // failed calls surface as error results instead of throwing.
        async batch(calls, opts) {
          return Promise.all(calls.map(async ([method, params = []]) => {
            try {
              return await this.call(method, params, opts);
            } catch (e) {
              return new RpcError(-1, e?.message ?? String(e), method);
            }
          }));
        },
      },
    };
    app.chainAdaptor = new ChainAdaptor({ rpc: app.rpc });
    app.chainAdaptor.config = new ChainConfig(discovery);
    app.chainAdaptor.promise = Promise.resolve(app.chainAdaptor.config);
    draw();
  }, { kind, config, discovery: (() => {
    const facts = chainDiscovery({
      native: config.native ?? false, reset: config.native === true && kind === 'send', nativeMessageSigning: config.nativeMessageSigning ?? false,
      network: config.chain ?? 'regtest',
    });
    if (config.native) facts.wallet = { native_receiving: { available: true, address_type: 'native', format: 'xpiaddr', template: 'keyhash' }, native_sending: { available: !config.noNativeSend, method: 'walletcreatefundednativepsbt' } };
    return facts;
  })(), compactSignature: COMPACT_SIGNATURE, nativeInputWire, psbtFixtures: config.psbtDoc ? PSBT_FIXTURES : null });
}

test('create default wallet passes empty name and selects it', async ({ page }) => {
  await mount(page, 'wallets');
  await page.getByRole('button', { name: 'Create default wallet', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.selected)).toBe('');
  expect(await page.evaluate(() => window.calls.find((c) => c.method === 'createwallet').params)).toEqual(['', false, false, '', false, false, true]);
  expect(await page.evaluate(() => window.refreshed)).toBe(1);
  await expect(page.getByRole('button', { name: 'Create default wallet', exact: true })).toHaveCount(0);
});

test('only a wallet opened here changes what the node loads at startup', async ({ page }) => {
  await mount(page, 'wallets', { loaded: ['theirs'], disk: ['theirs', 'mine'] });
  page.on('dialog', (dialog) => dialog.accept());
  const calls = (method) => page.evaluate((m) => window.calls.filter((c) => c.method === m).map((c) => c.params), method);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => calls('loadwallet')).toEqual([['mine', true]]);
  for (const name of ['theirs', 'mine']) {
    await page.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page.getByRole('listitem').filter({ hasText: name }).getByRole('button', { name: 'Close', exact: true })).toHaveCount(0);
  }
  expect(await calls('unloadwallet')).toEqual([['theirs'], ['mine', false]]);
});

test('backup, encryption and restore use the node and keep no passphrase', async ({ page }) => {
  await mount(page, 'wallets', { loaded: ['savings'], selected: 'savings' });
  page.on('dialog', (dialog) => dialog.accept());
  const call = (method) => page.evaluate((m) => window.calls.find((c) => c.method === m), method);
  const path = page.getByLabel("Backup file on the node's computer");
  await expect(path).toHaveValue(/^\/node\/data\/ecash-regtest-savings-backup-[\d-]+\.dat$/);
  const submit = page.getByRole('button', { name: 'Back up wallet' });
  for (const [typed, why] of [['/node/data/wallets', /wallets folder/], ['/safe/taken.dat', /already exists/]]) {
    await path.fill(typed);
    await submit.click();
    await expect(page.getByRole('alert')).toContainText(why);
  }
  expect(await call('backupwallet')).toBeUndefined();
  await page.getByRole('button', { name: 'Use it' }).click();
  await expect(path).toHaveValue(/^\/safe\/ecash-regtest-savings-backup-[\d-]+\.dat$/);
  await path.fill('/safe');
  await submit.click();
  await expect(page.getByText(/^Backup saved: \/safe\/ecash-regtest-savings-backup-[\d-]+\.dat$/)).toBeVisible();
  await page.evaluate(() => { window.calls = []; });
  await path.fill('/safe/one.dat');
  await page.getByRole('button', { name: 'Back up wallet' }).click();
  await expect(page.getByText('Backup saved: /safe/one.dat')).toBeVisible();
  expect(await call('backupwallet')).toEqual({ method: 'backupwallet', params: ['/safe/one.dat'], wallet: 'savings' });

  await page.getByLabel('New passphrase', { exact: true }).fill('correct horse');
  await page.getByLabel('Repeat new passphrase').fill('wrong');
  await page.getByRole('button', { name: 'Encrypt wallet' }).click();
  await expect(page.getByText('The passphrases do not match.')).toBeVisible();
  expect(await call('encryptwallet')).toBeUndefined();
  await page.getByLabel('Repeat new passphrase').fill('correct horse');
  await page.getByRole('button', { name: 'Encrypt wallet' }).click();
  await expect(page.getByTestId('backup-again')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Encrypt wallet' })).toHaveCount(0);
  expect(await call('encryptwallet')).toEqual({ method: 'encryptwallet', params: ['correct horse'], wallet: 'savings' });
  expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, history.state, document.body.innerHTML])))
    .not.toContain('correct horse');

  await page.getByLabel('Name for the restored wallet').fill('old');
  await page.getByLabel('Backup file to restore').fill('/safe/one.dat');
  await page.getByRole('button', { name: 'Restore wallet' }).click();
  await expect.poll(() => page.evaluate(() => window.selected)).toBe('old');
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'restorewallet').at(-1).params)).toEqual(['old', '/safe/one.dat', true]);
});

test('default created by another tab is opened without recreating', async ({ page }) => {
  await mount(page, 'wallets', { appearsAfterCheck: true });
  await page.getByRole('button', { name: 'Create default wallet', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.selected)).toBe('');
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'createwallet'))).toEqual([]);
  expect(await page.evaluate(() => window.calls.find((c) => c.method === 'loadwallet').params)).toEqual(['', true]);
});

test('existing default offers open instead of duplicate creation', async ({ page }) => {
  await mount(page, 'wallets', { disk: [''] });
  await expect(page.getByRole('button', { name: 'Open', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create default wallet', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.selected)).toBe('');
});

test('failed creation reports error without selecting a wallet', async ({ page }) => {
  await mount(page, 'wallets', { fail: 'createwallet' });
  await page.getByRole('button', { name: 'Create default wallet', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('RPC denied');
  expect(await page.evaluate(() => window.selected)).toBe(null);
  await expect(page.getByRole('button', { name: 'Create default wallet', exact: true })).toBeEnabled();
});

test('network action toggles node P2P in both directions', async ({ page }) => {
  await mount(page, 'network');
  await page.getByRole('button', { name: 'Disable peer networking', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Enable peer networking', exact: true })).toBeVisible();
  await expect(page.locator('#peer-network-help')).toContainText('disabled');
  await page.getByRole('button', { name: 'Enable peer networking', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Disable peer networking', exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'setnetworkactive').map((c) => c.params))).toEqual([[false], [true]]);
});


test('receiving address needs no request fields and is saved in the unnamed wallet', async ({ page }) => {
  await mount(page, 'receive');
  await page.getByRole('button', { name: 'Create receiving address', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Receiving address', exact: true })).toBeVisible();
  await expect(page.getByTestId('request-address')).toHaveText('ecregtest:qqtestaddress');
  await expect(page.getByRole('button', { name: 'Copy address', exact: true })).toBeVisible();
  await expect(page.locator('svg.qr')).toBeVisible();
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'getnewaddress'))).toEqual([{ method: 'getnewaddress', params: [''], wallet: '' }]);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('table')).toContainText('ecregtest:qqtestaddress');
  await expect(page.locator('.receive')).toContainText('Addresses and labels are saved in the node');
  await expect(page.getByRole('heading', { name: 'Requested payments' }).locator('..')).toContainText('No requests yet');
});

test('payment request keeps its amount, message, browser history and durable address', async ({ page }) => {
  await mount(page, 'receive');
  await page.getByLabel('Label (optional)', { exact: true }).fill('Coffee');
  await page.getByLabel('Amount (XEC, optional)', { exact: true }).fill('2.50');
  await page.getByLabel('Message (optional)', { exact: true }).fill('Thanks');
  await page.getByRole('button', { name: 'Create payment request', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Payment request', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('2.50');
  await expect(page.getByRole('dialog')).toContainText('Thanks');
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'getnewaddress'))).toEqual([{ method: 'getnewaddress', params: ['Coffee'], wallet: '' }]);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Requested payments' }).locator('..')).toContainText('Coffee');
  await expect(page.getByRole('heading', { name: 'Received by address' }).locator('..')).toContainText('ecregtest:qqtestaddress');
});


test('signing preserves whitespace on the selected unnamed wallet without exporting keys', async ({ page }) => {
  await mount(page, 'messages');
  await page.getByLabel('Signing address', { exact: true }).fill(' ecregtest:qkey ');
  const message = '  line one\nline two \n';
  await page.getByLabel('Message to sign', { exact: true }).fill(message);
  await page.getByRole('button', { name: 'Sign message', exact: true }).click();
  await expect(page.getByTestId('signed-message')).toContainText(COMPACT_SIGNATURE);
  await expect(page.getByRole('button', { name: 'Copy signature', exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.calls)).toEqual([
    { method: 'getwalletinfo', params: [], wallet: '' },
    { method: 'signmessage', params: ['ecregtest:qkey', message], wallet: '' },
    { method: 'verifymessage', params: ['ecregtest:qkey', COMPACT_SIGNATURE, message] },
  ]);
});

test('native message signing keeps the selected wallet and the exact message', async ({ page }) => {
  await mount(page, 'messages', { native: true, nativeMessageSigning: true });
  const address = encodeTyped('rxpi', new Uint8Array(32).fill(1), 1);
  const message = '  line one\nline two ';
  await page.getByLabel('Signing address', { exact: true }).fill(address);
  await page.getByLabel('Message to sign', { exact: true }).fill(message);
  await page.getByRole('button', { name: 'Sign message', exact: true }).click();
  await expect(page.getByTestId('signed-message')).toContainText(COMPACT_SIGNATURE);
  expect(await page.evaluate(() => window.calls)).toEqual([
    { method: 'getwalletinfo', params: [], wallet: '' },
    { method: 'signmessage', params: [address, message], wallet: '' },
    { method: 'verifymessage', params: [address, COMPACT_SIGNATURE, message] },
  ]);
});

test('locked wallet unlocks only for signing, relocks, and clears passphrase', async ({ page }) => {
  await mount(page, 'messages', { locked: true });
  await page.getByLabel('Signing address', { exact: true }).fill('ecregtest:qkey');
  await page.getByRole('button', { name: 'Sign message', exact: true }).click();
  await page.getByLabel('Wallet passphrase', { exact: true }).fill('temporary-secret');
  await page.getByRole('button', { name: 'Unlock and sign', exact: true }).click();
  await expect(page.getByTestId('signed-message')).toBeVisible();
  expect(await page.evaluate(() => window.calls.map((c) => c.method))).toEqual(['getwalletinfo', 'walletpassphrase', 'signmessage', 'verifymessage', 'walletlock']);
  expect(await page.evaluate(() => window.calls.filter((c) => c.method !== 'verifymessage').every((c) => c.wallet === ''))).toBe(true);
  expect(await page.evaluate(() => Object.values(localStorage).some((v) => v.includes('temporary-secret')))).toBe(false);
  await expect(page.getByLabel('Wallet passphrase', { exact: true })).toHaveCount(0);
});

test('unsupported signing address is reported and temporarily unlocked wallet still relocks', async ({ page }) => {
  await mount(page, 'messages', { locked: true, fail: 'signmessage', failureMessage: 'Address does not refer to key' });
  await page.getByLabel('Signing address', { exact: true }).fill('xpi-native');
  await page.getByRole('button', { name: 'Sign message', exact: true }).click();
  await page.getByLabel('Wallet passphrase', { exact: true }).fill('temporary-secret');
  await page.getByRole('button', { name: 'Unlock and sign', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Address does not refer to key');
  await expect(page.getByLabel('Wallet passphrase', { exact: true })).toHaveValue('');
  expect(await page.evaluate(() => window.calls.map((c) => c.method))).toEqual(['getwalletinfo', 'walletpassphrase', 'signmessage', 'walletlock']);
});

test('relock failure is visible even after successful signing', async ({ page }) => {
  await mount(page, 'messages', { locked: true, fail: 'walletlock' });
  await page.getByLabel('Signing address', { exact: true }).fill('ecregtest:qkey');
  await page.getByRole('button', { name: 'Sign message', exact: true }).click();
  await page.getByLabel('Wallet passphrase', { exact: true }).fill('temporary-secret');
  await page.getByRole('button', { name: 'Unlock and sign', exact: true }).click();
  await expect(page.getByTestId('signed-message')).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Could not relock the wallet');
});

test('verification works without any wallet and sends the exact message', async ({ page }) => {
  await mount(page, 'messages', { noWallet: true });
  await expect(page.getByRole('tab', { name: 'Verify message', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: 'Sign message', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign message', exact: true })).toBeDisabled();
  await page.getByRole('tab', { name: 'Verify message', exact: true }).click();
  await page.getByLabel('Verification address', { exact: true }).fill('ecregtest:qkey');
  await page.getByLabel('Signature to verify', { exact: true }).fill('compact-signature==');
  const message = ' \n exact text \n';
  await page.getByLabel('Message to verify', { exact: true }).fill(message);
  await page.getByRole('button', { name: 'Verify message', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Valid signature');
  expect(await page.evaluate(() => window.calls)).toEqual([{ method: 'verifymessage', params: ['ecregtest:qkey', 'compact-signature==', message] }]);
  await page.getByLabel('Message to verify', { exact: true }).fill('changed');
  await expect(page.getByRole('status')).toHaveCount(0);
});

test('verification rejects mismatches clearly', async ({ page }) => {
  await mount(page, 'messages', { verify: false });
  await page.getByRole('tab', { name: 'Verify message', exact: true }).click();
  await page.getByLabel('Verification address', { exact: true }).fill('ecregtest:qkey');
  await page.getByLabel('Signature to verify', { exact: true }).fill('wrong-signature==');
  await page.getByRole('button', { name: 'Verify message', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Signature does not match');
});


for (const size of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }]) {
  test(`desktop shell keeps navigation and status visible while content scrolls at ${size.width}`, async ({ page }) => {
    await page.setViewportSize(size);
    await mount(page, 'wallets', { shell: true, long: true });
    await expect(page.getByRole('button', { name: 'Create default wallet', exact: true })).toBeEnabled();
    const before = await page.locator('.sidebar').boundingBox();
    await page.locator('#content-39').scrollIntoViewIfNeeded();
    const after = await page.locator('.sidebar').boundingBox();
    expect(after.y).toBe(before.y);
    await expect(page.getByRole('link', { name: 'Overview', exact: true })).toBeInViewport();
    await expect(page.locator('.topbar')).toBeInViewport();
    await expect(page.locator('.statusbar')).toBeInViewport();
    await expect(page.locator('#content-39')).toBeInViewport();
    expect(await page.locator('.content').evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(size.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
    // Keyboard users can focus the scroll area and reach its last control.
    await page.locator('.content').focus();
    await page.keyboard.press('Control+End');
    await expect(page.locator('#content-39')).toBeInViewport();
  });
}

test('wallet management and both creation actions fit a laptop viewport', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await mount(page, 'wallets', { shell: true });
  await expect(page.getByRole('button', { name: 'Create default wallet', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Create wallet', exact: true })).toBeInViewport();
  await expect(page.getByLabel('Wallet name', { exact: true })).toBeInViewport();
  await expect(page.getByRole('heading', { name: 'Open wallets', exact: true })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('wallets-laptop.png'), fullPage: true });
});

test('mobile layout stacks wallet controls and keeps final controls reachable without page overflow', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mount(page, 'wallets', { shell: true, long: true });
  await expect(page.getByRole('button', { name: 'Create default wallet', exact: true })).toBeEnabled();
  await page.locator('#content-39').scrollIntoViewIfNeeded();
  await expect(page.locator('#content-39')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.getByRole('link', { name: 'Node', exact: true }).focus();
  await expect(page.getByRole('link', { name: 'Node', exact: true })).toBeInViewport();
  expect(await page.getByRole('link', { name: 'Node', exact: true }).evaluate((e) => e.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: testInfo.outputPath('wallets-mobile.png'), fullPage: false });
});


test('message tabs preserve both forms and support arrow Home and End navigation', async ({ page }) => {
  await mount(page, 'messages');
  await page.getByLabel('Signing address', { exact: true }).fill('ecregtest:qkey');
  await page.getByLabel('Message to sign', { exact: true }).fill('sign text');
  await page.getByRole('tab', { name: 'Verify message', exact: true }).click();
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await page.getByLabel('Message to verify', { exact: true }).fill('verify text');
  await page.getByRole('tab', { name: 'Verify message', exact: true }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('tab', { name: 'Sign message', exact: true })).toBeFocused();
  await expect(page.getByLabel('Message to sign', { exact: true })).toHaveValue('sign text');
  await expect(page.getByLabel('Signing address', { exact: true })).toHaveValue('ecregtest:qkey');
  await page.keyboard.press('End');
  await expect(page.getByRole('tab', { name: 'Verify message', exact: true })).toBeFocused();
  await expect(page.getByLabel('Message to verify', { exact: true })).toHaveValue('verify text');
  await page.keyboard.press('Home');
  await expect(page.getByRole('tab', { name: 'Sign message', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Verify message', exact: true })).toHaveAttribute('aria-selected', 'true');
});


test('mining is opt-in and unavailable GPU does not fake counts or disable explicit regtest controls', async ({ page }) => {
  await mount(page, 'mining', { disableGpu: true });
  expect(await page.evaluate(() => window.calls)).toEqual([]);
  await expect(page.getByRole('button', { name: 'Start GPU mining', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Mine 1 test block', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Create payout address', exact: true }).click();
  await expect(page.getByLabel('Payout address', { exact: true })).toHaveValue('ecregtest:qqtestaddress');
  await page.getByRole('button', { name: 'Mine 1 test block', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Generated 1 test block.' })).toBeVisible();
  await page.getByRole('button', { name: 'Mine 101 test blocks', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Generated 101 test blocks.' })).toBeVisible();
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'generatetoaddress').map((c) => c.params))).toEqual([[1, 'ecregtest:qqtestaddress'], [101, 'ecregtest:qqtestaddress']]);
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'getnewaddress')[0].wallet)).toBe('');
  await expect(page.locator('.mining')).toContainText('not browser GPU hashing');
});

test('instant mining is absent on mainnet and stale regtest state cannot trigger mainnet generation', async ({ page }) => {
  await mount(page, 'mining', { chain: 'main' });
  await expect(page.getByRole('button', { name: 'Mine 1 test block', exact: true })).toHaveCount(0);
  await mount(page, 'mining', { actualChain: 'main' });
  await page.getByLabel('Payout address', { exact: true }).fill('address');
  await page.getByRole('button', { name: 'Mine 1 test block', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('only on regtest');
  expect(await page.evaluate(() => window.calls.some((c) => c.method === 'generatetoaddress'))).toBe(false);
});


test('GPU mining starts only on click and hiding the tab stops it without auto-resume', async ({ page }) => {
  const header = new Uint8Array(80); header.fill(0xab, 4, 36); new DataView(header.buffer).setUint32(72, 0x207fffff, true);
  const pow = { version: 1, algorithm: 'sha256d', headerbytes: 80, nonceoffset: 76, noncebytes: 4, noncebyteorder: 'little', hashbyteorder: 'little', targetbyteorder: 'big', template_rpc: 'getrawunsolvedblock', submit_rpc: 'submitblock' };
  const rawTemplate = { blockhex: Buffer.from(header).toString('hex') + '0100', target: '7fffff' + '00'.repeat(29) };
  await mount(page, 'mining', { fakeWorker: true, pow, rawTemplate });
  await page.getByLabel('Payout address', { exact: true }).fill('payout');
  expect(await page.evaluate(() => window.workerStarts)).toBe(0);
  await page.getByRole('button', { name: 'Start GPU mining', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.workerStarts)).toBe(1);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.getByRole('button', { name: 'Stop mining', exact: true })).toBeDisabled();
  await expect(page.getByRole('status').filter({ hasText: 'Paused because this tab is hidden' })).toBeVisible();
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  expect(await page.evaluate(() => window.workerStarts)).toBe(1);
  expect(await page.evaluate(() => window.workerStops)).toBe(1);
  await expect(page.getByRole('button', { name: 'Start GPU mining', exact: true })).toBeEnabled();
});


const nativeDestination = 'rxpi1p90pykajsz2qypfuf7upzatqy9jew6vs3hukz6dms8n0xa9x3fd4sv6wc0drg';
const nativeTxid = '0123456789abcdef'.repeat(4);
const reversedNativeTxid = Buffer.from(nativeTxid, 'hex').reverse().toString('hex');
const nativeRpcFormats = [
  { format: 'reversed', txid: reversedNativeTxid, otherOrder: nativeTxid, nativeOutputFields: false },
  { format: 'digest order', txid: nativeTxid, otherOrder: reversedNativeTxid, nativeOutputFields: true },
];
async function nativeReview(page) {
  await page.getByLabel('Pay to').fill(nativeDestination);
  await expect(page.locator('.address-status')).toHaveText('✓ valid');
  await page.getByLabel(/^Amount/).fill('1');
  await page.getByRole('button', { name: 'Review' }).click();
}
for (const { format, txid, otherOrder, nativeOutputFields } of nativeRpcFormats) {
  test(`native send signs the exact reviewed PSBT and broadcasts once with ${format} transaction IDs`, async ({ page }) => {
    await mount(page, 'send', { native: true, txid, nativeOutputFields });
    await nativeReview(page);
    await expect(page.getByRole('dialog', { name: 'Confirm payment' })).toBeVisible();
    await expect(page.getByTestId('fee-preview')).toContainText('0.01');
    const callsBefore = await page.evaluate(() => window.calls);
    expect(callsBefore.find((c) => c.method === 'walletcreatefundednativepsbt').params).toEqual([[{ [nativeDestination]: '1.000000' }], []]);
    expect(callsBefore.find((c) => c.method === 'getaddressinfo')).toEqual({
      method: 'getaddressinfo', params: [encodeTyped('rxpi', new Uint8Array(32).fill(0x44), 0)], wallet: '',
    });
    expect(callsBefore.some((c) => ['walletprocesspsbt', 'sendrawtransaction'].includes(c.method))).toBe(false);
    await page.getByTestId('confirm-send').click();
    await expect(page.getByTestId('sent-txid')).toHaveText(txid);
    const calls = await page.evaluate(() => window.calls);
    expect(calls.find((c) => c.method === 'walletprocesspsbt').params).toEqual(['reviewed-psbt', true, 'DEFAULT']);
    expect(calls.find((c) => c.method === 'finalizepsbt').params).toEqual(['signed-psbt']);
    const decoded = calls.findIndex((call) => call.method === 'decoderawtransaction');
    const broadcast = calls.findIndex((call) => call.method === 'sendrawtransaction');
    expect(decoded).toBeGreaterThan(-1);
    expect(broadcast).toBeGreaterThan(decoded);
    expect(calls[broadcast].params).toEqual(calls[decoded].params);
    expect(calls[broadcast].params[0]).toMatch(/^07000000/);
    expect(calls.filter((c) => c.method === 'sendrawtransaction')).toHaveLength(1);
    expect(calls.some((c) => c.method === 'sendmany')).toBe(false);
  });

  test(`native send blocks a finalized ID in the opposite order to the ${format} PSBT ID`, async ({ page }) => {
    await mount(page, 'send', { native: true, txid, finalizedTxid: otherOrder, nativeOutputFields: !nativeOutputFields });
    await nativeReview(page);
    await expect(page.getByRole('dialog', { name: 'Confirm payment' })).toBeVisible();
    await page.getByTestId('confirm-send').click();
    await expect(page.getByRole('alert')).toHaveText('The signed payment does not match the reviewed payment.');
    await expect(page.getByTestId('send-result')).toHaveCount(0);
    const calls = await page.evaluate(() => window.calls.map(call => call.method));
    expect(calls.filter(method => method === 'decoderawtransaction')).toHaveLength(1);
    expect(calls.filter(method => ['sendrawtransaction', 'sendmany'].includes(method))).toEqual([]);
  });

  test(`native send reports an unknown status for the opposite-order broadcast ID after a ${format} review`, async ({ page }) => {
    await mount(page, 'send', { native: true, txid, broadcastTxid: otherOrder, nativeOutputFields });
    await nativeReview(page);
    await page.getByTestId('confirm-send').click();
    await expect(page.getByRole('alert')).toHaveText('The node returned a different transaction ID. The payment status is unknown.');
    await expect(page.getByTestId('send-result')).toHaveCount(0);
    const calls = await page.evaluate(() => window.calls.map(call => call.method));
    expect(calls.filter(method => method === 'sendrawtransaction')).toHaveLength(1);
    expect(calls).not.toContain('sendmany');
  });
}

test('native send accepts a reviewed payment without change', async ({ page }) => {
  await mount(page, 'send', { native: true, noChange: true });
  await nativeReview(page);
  await page.getByTestId('confirm-send').click();
  await expect(page.getByTestId('sent-txid')).toHaveText('aa'.repeat(32));
  expect(await page.evaluate(() => window.calls.some((call) => call.method === 'getaddressinfo'))).toBe(false);
});

test('native send reports an unknown status when broadcast returns another transaction ID', async ({ page }) => {
  await mount(page, 'send', { native: true, broadcastTxid: 'bb'.repeat(32) });
  await nativeReview(page);
  await page.getByTestId('confirm-send').click();
  await expect(page.getByRole('alert')).toHaveText('The node returned a different transaction ID. The payment status is unknown.', { timeout: 3000 });
  await expect(page.getByTestId('send-result')).toHaveCount(0);
  expect(await page.evaluate(() => window.calls.filter(call => call.method === 'sendrawtransaction'))).toHaveLength(1);
});

for (const changedTemplate of ['amount', 'destination']) {
  test(`native send rejects a funded payment with a different actual ${changedTemplate}`, async ({ page }) => {
    await mount(page, 'send', { native: true, changedTemplate });
    await nativeReview(page);
    await expect(page.getByRole('alert')).toContainText('The wallet prepared a different recipient or amount.');
    expect(await page.evaluate(() => window.calls.some(call => ['walletprocesspsbt', 'sendrawtransaction'].includes(call.method)))).toBe(false);
  });
}

for (const changedFinal of ['amount', 'destination', 'change', 'count']) {
  test(`native send blocks a finalized payment with a changed ${changedFinal}`, async ({ page }) => {
    await mount(page, 'send', { native: true, changedFinal });
    await nativeReview(page);
    await page.getByTestId('confirm-send').click();
    await expect(page.getByRole('alert')).toContainText('The signed payment does not match the reviewed payment.');
    expect(await page.evaluate(() => window.calls.filter(call => call.method === 'decoderawtransaction'))).toHaveLength(1);
    expect(await page.evaluate(() => window.calls.some(call => call.method === 'sendrawtransaction'))).toBe(false);
  });
}

test('native send refuses unexpected change or change owned by another wallet', async ({ page }) => {
  await mount(page, 'send', { native: true, unexpectedChange: true });
  await nativeReview(page);
  await expect(page.getByRole('alert')).toContainText('unexpected number of payment outputs');
  expect(await page.evaluate(() => window.calls.some(call => call.method === 'walletprocesspsbt'))).toBe(false);
  await mount(page, 'send', { native: true, foreignChange: true });
  await nativeReview(page);
  await expect(page.getByRole('alert')).toContainText('could not verify that the change belongs to it');
  expect(await page.evaluate(() => window.calls.some(call => call.method === 'walletprocesspsbt'))).toBe(false);
});

test('legacy send uses the wallet send path without native payment verification', async ({ page }) => {
  await mount(page, 'send');
  await page.getByLabel('Pay to').fill('ecregtest:qqtestaddress');
  await expect(page.locator('.address-status')).toHaveText('✓ valid');
  await page.getByLabel(/^Amount/).fill('1');
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByTestId('confirm-send').click();
  await expect(page.getByTestId('sent-txid')).toHaveText('aa'.repeat(32));
  const calls = await page.evaluate(() => window.calls);
  expect(calls.find(call => call.method === 'sendmany').params).toEqual(['', { 'ecregtest:qqtestaddress': '1.00' }, null, null, []]);
  expect(calls.some(call => ['decodepsbt', 'decoderawtransaction'].includes(call.method))).toBe(false);
});
test('native send refuses missing capability and missing fee without signing', async ({ page }) => {
  await mount(page, 'send', { native: true, noNativeSend: true });
  await nativeReview(page);
  await expect(page.getByRole('alert')).toContainText('does not advertise native wallet sending');
  expect(await page.evaluate(() => window.calls.some((c) => c.method === 'walletcreatefundednativepsbt'))).toBe(false);
  await mount(page, 'send', { native: true, missingFee: true });
  await nativeReview(page);
  await expect(page.getByRole('alert')).toContainText('did not return the reviewed fee');
  expect(await page.evaluate(() => window.calls.some((c) => c.method === 'walletprocesspsbt'))).toBe(false);
});
test('native send never broadcasts an incomplete signature', async ({ page }) => {
  await mount(page, 'send', { native: true, incomplete: true });
  await nativeReview(page);
  await page.getByTestId('confirm-send').click();
  await expect(page.getByRole('alert')).toContainText('could not fully sign');
  expect(await page.evaluate(() => window.calls.some((c) => c.method === 'sendrawtransaction'))).toBe(false);
});

test('native review validates the newly edited recipient and shows exact net amount', async ({ page }) => {
  await mount(page, 'send', { native: true });
  const next = await page.evaluate(async () => {
    const { encodeTyped } = await import('/wallet/lib/xpiaddr.js');
    return encodeTyped('rxpi', new Uint8Array(32).fill(8), 1);
  });
  await page.getByLabel('Pay to').fill(nativeDestination);
  await expect(page.locator('.address-status')).toHaveText('✓ valid');
  await page.getByLabel(/^Amount/).fill('1');
  await page.getByLabel('Subtract fee from amount').check();
  await page.getByLabel('Pay to').fill(next);
  await page.getByRole('button', { name: 'Review' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm payment' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(next);
  await expect(dialog).not.toContainText(nativeDestination);
  await expect(dialog).toContainText('0.99');
  await expect(dialog).toContainText('after fee');
  const calls = await page.evaluate(() => window.calls);
  expect(calls.find((c) => c.method === 'walletcreatefundednativepsbt').params).toEqual([[{ [next]: '1.000000' }], [0]]);
});


const legacyUnspents = [
  { txid: 'ab'.repeat(32), vout: 0, address: 'ecregtest:qqtestaddress', label: 'coffee', scriptPubKey: '76a9140088ac',
    amount: 12.5, confirmations: 6, spendable: true, solvable: true, safe: true },
  { txid: 'cd'.repeat(32), vout: 3, address: 'ecregtest:qrfresh', scriptPubKey: '76a9140188ac',
    amount: 0.25, confirmations: 1, spendable: true, solvable: true, safe: true },
  { txid: 'ef'.repeat(32), vout: 1, address: 'ecregtest:qrwatch', label: 'watch only', scriptPubKey: '00',
    amount: 100, confirmations: 120, spendable: false, solvable: true, safe: true },
];

test('legacy coin control funds the review and the send from selected inputs and a custom change address', async ({ page }) => {
  await mount(page, 'send', { unspents: legacyUnspents });
  await page.getByLabel('Pay to').fill('ecregtest:qqtestaddress');
  await expect(page.locator('.address-status')).toHaveText('✓ valid');
  await page.getByLabel(/^Amount/).fill('1');
  await page.getByLabel('Subtract fee from amount').check();
  await page.getByTestId('open-inputs').click();
  const drawer = page.getByRole('dialog', { name: 'Select inputs' });
  await expect(drawer).toBeVisible();
  await expect(page.getByTestId('utxo-row')).toHaveCount(3);
  await expect(page.getByTestId('utxo-amount').first()).toContainText('12.50');
  await expect(page.getByTestId('utxo-select').nth(2)).toBeDisabled();
  await page.getByTestId('utxo-select').first().check();
  await drawer.getByLabel('Custom change address').fill('ecregtest:qrchange');
  await expect(drawer.locator('.address-status')).toHaveText('✓ valid');
  await page.getByTestId('apply-inputs').click();
  await expect(page.getByRole('dialog', { name: 'Select inputs' })).toHaveCount(0);
  await expect(page.getByTestId('coin-control-summary')).toContainText('1 input selected');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('dialog', { name: 'Confirm payment' })).toBeVisible();
  await page.getByTestId('confirm-send').click();
  await expect(page.getByTestId('sent-txid')).toHaveText('aa'.repeat(32));
  const calls = await page.evaluate(() => window.calls);
  expect(calls.filter((c) => c.method === 'listunspent')).toEqual([{ method: 'listunspent', params: [], wallet: '' }]);
  expect(calls.filter((c) => c.method === 'listlockunspent')).toEqual([{ method: 'listlockunspent', params: [], wallet: '' }]);
  expect(calls.find((c) => c.method === 'walletcreatefundedpsbt').params).toEqual([
    [{ txid: 'ab'.repeat(32), vout: 0 }],
    [{ 'ecregtest:qqtestaddress': '1.00' }],
    0,
    { subtractFeeFromOutputs: [0], changeAddress: 'ecregtest:qrchange' },
  ]);
  expect(calls.find((c) => c.method === 'send').params).toEqual([
    { 'ecregtest:qqtestaddress': '1.00' },
    { inputs: [{ txid: 'ab'.repeat(32), vout: 0 }], change_address: 'ecregtest:qrchange', subtract_fee_from_outputs: [0] },
  ]);
  expect(calls.some((c) => c.method === 'sendmany')).toBe(false);
});

test('legacy coin control requires a selected input before a custom change address can apply', async ({ page }) => {
  await mount(page, 'send', { unspents: legacyUnspents });
  await page.getByTestId('open-inputs').click();
  const drawer = page.getByRole('dialog', { name: 'Select inputs' });
  await expect(drawer).toBeVisible();
  await expect(page.getByTestId('apply-inputs')).toBeEnabled();
  await drawer.getByLabel('Custom change address').fill('ecregtest:qrchange');
  await expect(drawer.locator('.address-status')).toHaveText('✓ valid');
  await expect(page.getByTestId('apply-inputs')).toBeDisabled();
});

const nativeRootA = '11'.repeat(32);
const nativeRootB = '22'.repeat(32);
const nativePolicyScript = (root) => `00${'00'.repeat(8)}01${root}010100`;
const nativeAddr = (root) => encode('rxpi', hexToBytes(root));
const nativeUnspents = [
  { txid: 'ab'.repeat(32), vout: 0, address: nativeAddr(nativeRootA), scriptPubKey: nativePolicyScript(nativeRootA),
    amount: 5.25, confirmations: 4, spendable: true, solvable: true, safe: true },
  { txid: 'cd'.repeat(32), vout: 2, address: nativeAddr(nativeRootB), scriptPubKey: nativePolicyScript(nativeRootB),
    amount: 2.5, confirmations: 10, spendable: true, solvable: true, safe: true },
];

test('native coin control keeps a locked row visible from the lock list and unlocks it back into the listed inputs', async ({ page }) => {
  await mount(page, 'send', {
    native: true,
    unspents: nativeUnspents,
    lockedUtxos: [{ txid: 'ab'.repeat(32), vout: 0 }],
    balances: { mine: { trusted: '7.75', untrusted_pending: '0.00', immature: '2.50' } },
  });
  await page.getByTestId('open-inputs').click();
  const drawer = page.getByRole('dialog', { name: 'Select inputs' });
  await expect(drawer).toBeVisible();
  await expect(page.getByTestId('utxo-row')).toHaveCount(2);
  await expect(page.getByTestId('utxo-select')).toHaveCount(0);
  await expect(page.getByTestId('change-address')).toHaveCount(0);
  await expect(page.getByTestId('coin-control-note')).toContainText('confirmed inputs automatically');
  await expect(page.getByTestId('coin-control-note')).toContainText('Locked inputs are excluded');
  await expect(page.getByTestId('immature-footnote')).toContainText('2.50');
  // The daemon omits the locked outpoint from listunspent; the drawer restores
  // it from the lock list, enriched with node-level gettxout data.
  const lockedRow = page.getByTestId('utxo-row').last();
  await expect(lockedRow).toContainText(nativeAddr(nativeRootA));
  await expect(lockedRow).toContainText('5.25');
  await expect(lockedRow.getByTestId('utxo-lock')).toHaveAttribute('aria-pressed', 'true');
  // Unlocking returns the row to its full listunspent data at its own position.
  await lockedRow.getByTestId('utxo-lock').click();
  const restored = page.getByTestId('utxo-row').first();
  await expect(restored).toContainText(nativeAddr(nativeRootA));
  await expect(restored.getByTestId('utxo-lock')).toHaveAttribute('aria-pressed', 'false');
  const calls = await page.evaluate(() => window.calls);
  expect(calls.filter((c) => c.method === 'gettxout')).toEqual([{ method: 'gettxout', params: ['ab'.repeat(32), 0] }]);
  expect(calls.find((c) => c.method === 'lockunspent').params).toEqual([true, [{ txid: 'ab'.repeat(32), vout: 0 }]]);
  // Re-lock: the row moves back to the lock-list-only tail.
  await restored.getByTestId('utxo-lock').click();
  const lockedAgain = page.getByTestId('utxo-row').last();
  await expect(lockedAgain.getByTestId('utxo-lock')).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'lockunspent')[1].params)).toEqual([false, [{ txid: 'ab'.repeat(32), vout: 0 }]]);
  expect(await page.evaluate(() => window.calls.filter((c) => c.method === 'gettxout').length)).toBe(2);
});

test('coin control drawer omits the immature footnote when nothing is immature', async ({ page }) => {
  await mount(page, 'send', {
    unspents: legacyUnspents,
    balances: { mine: { trusted: '12.75', untrusted_pending: '0.00', immature: '0.00' } },
  });
  await page.getByTestId('open-inputs').click();
  await expect(page.getByRole('dialog', { name: 'Select inputs' })).toBeVisible();
  await expect(page.getByTestId('immature-footnote')).toHaveCount(0);
});


test('psbt view decodes a pasted native document and offers no analyze step', async ({ page }) => {
  await mount(page, 'psbt', { native: true, psbtDoc: 'native' });
  await page.getByTestId('psbt-input').fill(PSBT_FIXTURES.native.psbt);
  await page.getByTestId('decode-psbt').click();
  await expect(page.getByTestId('psbt-format')).toHaveText('Lotus PSBT');
  await expect(page.getByTestId('psbt-header')).toContainText(String(PSBT_FIXTURES.native.decode.psbt_version));
  await expect(page.getByTestId('psbt-header')).toContainText(PSBT_FIXTURES.native.decode.chain_id);
  await expect(page.getByTestId('psbt-input-row')).toHaveCount(1);
  await expect(page.getByTestId('psbt-output-row')).toHaveCount(2);
  await expect(page.getByTestId('psbt-output-row').first()).toContainText('1.50');
  await expect(page.getByTestId('psbt-fee')).toHaveCount(0);
  await expect(page.getByTestId('analyze-psbt')).toHaveCount(0);
  await expect(page.getByTestId('psbt-analysis')).toHaveCount(0);
  await expect(page.getByTestId('copy-psbt')).toBeVisible();
  await expect(page.getByTestId('download-psbt')).toBeVisible();
  expect(await page.evaluate(() => window.calls)).toEqual([
    { method: 'decodepsbt', params: [PSBT_FIXTURES.native.psbt] },
  ]);
});

test('psbt view accepts a .psbt file upload as the document source', async ({ page }) => {
  await mount(page, 'psbt', { native: true, psbtDoc: 'native' });
  await page.getByTestId('psbt-file').setInputFiles({
    name: 'transaction.psbt', mimeType: 'text/plain', buffer: Buffer.from(PSBT_FIXTURES.native.psbt, 'utf8'),
  });
  await expect(page.getByTestId('psbt-input')).toHaveValue(PSBT_FIXTURES.native.psbt);
  await page.getByTestId('decode-psbt').click();
  await expect(page.getByTestId('psbt-format')).toHaveText('Lotus PSBT');
});

test('psbt view carries a native document through process, finalize and broadcast with exact parameters', async ({ page }) => {
  await mount(page, 'psbt', { native: true, psbtDoc: 'native' });
  await page.getByTestId('psbt-input').fill(PSBT_FIXTURES.native.psbt);
  await page.getByTestId('decode-psbt').click();
  await expect(page.getByTestId('psbt-decoded')).toBeVisible();
  await page.getByTestId('process-psbt').click();
  await expect(page.getByTestId('psbt-process-result')).toContainText('Signed');
  await expect(page.getByTestId('psbt-process-result')).toContainText('1 slot');
  await page.getByTestId('finalize-psbt').click();
  await expect(page.getByTestId('psbt-finalize-result')).toContainText('Ready to broadcast');
  await page.getByTestId('broadcast-psbt').click();
  await expect(page.getByTestId('psbt-txid')).toHaveText('aa'.repeat(32));
  const calls = await page.evaluate(() => window.calls);
  const procIdx = calls.findIndex((c) => c.method === 'walletprocesspsbt');
  const finIdx = calls.findIndex((c) => c.method === 'finalizepsbt');
  const bcastIdx = calls.findIndex((c) => c.method === 'sendrawtransaction');
  expect(calls[procIdx]).toEqual({ method: 'walletprocesspsbt', params: [PSBT_FIXTURES.native.psbt, true], wallet: '' });
  expect(calls[finIdx].params).toEqual([PSBT_FIXTURES.native.process.psbt, true]);
  expect(calls[bcastIdx].params).toEqual([PSBT_FIXTURES.native.finalize.hex]);
  expect(procIdx).toBeGreaterThan(-1);
  expect(procIdx).toBeLessThan(finIdx);
  expect(finIdx).toBeLessThan(bcastIdx);
  expect(calls.filter((c) => c.method === 'sendrawtransaction')).toHaveLength(1);
  expect(calls.some((c) => c.method === 'analyzepsbt')).toBe(false);
  expect(await page.getByTestId('psbt-txid').getAttribute('href')).toBe(`#/tx/${'aa'.repeat(32)}?w=`);
});

test('psbt view exports the processed document for an external signer round trip', async ({ page }) => {
  await mount(page, 'psbt', { native: true, psbtDoc: 'native' });
  await page.getByTestId('psbt-input').fill(PSBT_FIXTURES.native.psbt);
  await page.getByTestId('decode-psbt').click();
  await page.getByTestId('process-psbt').click();
  await expect(page.getByTestId('psbt-process-result')).toContainText('Signed');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByTestId('copy-psbt').click();
  await expect(page.getByTestId('copy-psbt')).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(PSBT_FIXTURES.native.process.psbt);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('download-psbt').click(),
  ]);
  expect(download.suggestedFilename()).toBe('transaction.psbt');
});

test('psbt view decodes a legacy document and analyzes the next signing role', async ({ page }) => {
  await mount(page, 'psbt', { psbtDoc: 'legacy' });
  await page.getByTestId('psbt-input').fill(PSBT_FIXTURES.legacy.psbt);
  await page.getByTestId('decode-psbt').click();
  await expect(page.getByTestId('psbt-format')).toHaveText('Legacy PSBT');
  await expect(page.getByTestId('psbt-output-row').first()).toContainText('1.00');
  await expect(page.getByTestId('psbt-output-row').first()).toContainText(PSBT_FIXTURES.legacy.decode.tx.vout[0].scriptPubKey.addresses[0]);
  await expect(page.getByTestId('analyze-psbt')).toBeVisible();
  await page.getByTestId('analyze-psbt').click();
  await expect(page.getByTestId('psbt-analysis')).toContainText('updater');
  await expect(page.getByTestId('psbt-analysis-input').first()).toContainText('UTXO missing');
  const calls = await page.evaluate(() => window.calls);
  expect(calls.find((c) => c.method === 'decodepsbt').params).toEqual([PSBT_FIXTURES.legacy.psbt]);
  expect(calls.find((c) => c.method === 'analyzepsbt').params).toEqual([PSBT_FIXTURES.legacy.psbt]);
});

test('psbt view stops at an incomplete wallet signature without finalize or broadcast', async ({ page }) => {
  await mount(page, 'psbt', { native: true, psbtDoc: 'native', psbtIncomplete: true });
  await page.getByTestId('psbt-input').fill(PSBT_FIXTURES.native.psbt);
  await page.getByTestId('decode-psbt').click();
  await page.getByTestId('process-psbt').click();
  await expect(page.getByTestId('psbt-process-result')).toContainText('could not finish signing');
  await expect(page.getByTestId('psbt-process-error')).toContainText('some slots lack signatures');
  await expect(page.getByTestId('finalize-psbt')).toHaveCount(0);
  await expect(page.getByTestId('broadcast-psbt')).toHaveCount(0);
  expect(await page.evaluate(() => window.calls.some((c) => c.method === 'finalizepsbt'))).toBe(false);
});

test('psbt view rejects empty and non-base64 input without any RPC', async ({ page }) => {
  await mount(page, 'psbt', { native: true, psbtDoc: 'native' });
  await page.getByTestId('decode-psbt').click();
  await expect(page.getByTestId('psbt-input-error')).toHaveText('enter a PSBT');
  expect(await page.evaluate(() => window.calls)).toEqual([]);
  await page.getByTestId('psbt-input').fill('not base64!');
  await page.getByTestId('decode-psbt').click();
  await expect(page.getByTestId('psbt-input-error')).toHaveText('this does not look like a base64 PSBT');
  expect(await page.evaluate(() => window.calls)).toEqual([]);
});

test('psbt view surfaces a decode failure without rendering a document', async ({ page }) => {
  await mount(page, 'psbt', { native: true, psbtDoc: 'native', fail: 'decodepsbt' });
  await page.getByTestId('psbt-input').fill(PSBT_FIXTURES.native.psbt);
  await page.getByTestId('decode-psbt').click();
  await expect(page.getByRole('alert')).toContainText('RPC denied');
  await expect(page.getByTestId('psbt-decoded')).toHaveCount(0);
  expect(await page.evaluate(() => window.calls.some((c) => c.method === 'analyzepsbt'))).toBe(false);
});
