// Send: several recipients, labels, subtract fee, fee preview, confirm,
// unlock prompt for encrypted wallets, payment URIs.

import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone.mjs';
import { Amount, Modal, ErrorText, Field, Spinner, useAsync } from '../ui/components.js';
import { AddressInput, useAddressValidation } from '../ui/address.js';
import { parseAmount, toRpc, fromRpc, AmountError } from '../lib/amount.js';
import { reviewNativePayment, verifyFinalNativePayment } from '../lib/native-payment.js';
import { fundedPsbtParams, sendOptions, loadInputs, lockInput, outpointKey } from '../lib/coincontrol.js';
import { RpcError, describeError, RPC_WALLET_PASSPHRASE_INCORRECT } from '../lib/rpc.js';
import { routeHash } from '../router.js';
import { NoWallet } from './overview.js';

let nextId = 1;
const blank = () => ({ id: nextId++, address: '', label: '', amount: '', subtractFee: false });

/** Validate the form; returns {errors, outputs} where outputs is in recipient order. */
export function checkRecipients(recipients, validations, decimals) {
  const errors = {};
  const seen = new Set();
  const outputs = [];
  for (const r of recipients) {
    const e = {};
    const v = validations[r.id];
    const addr = r.address.trim();
    if (!addr) e.address = 'enter an address';
    else if (v?.status === 'invalid') e.address = v.message;
    else if (v?.status !== 'valid') e.address = 'address not checked yet';
    const norm = v?.normalized ?? addr;
    if (addr && seen.has(norm)) e.address = 'the same address appears twice; combine the amounts';
    seen.add(norm);
    let units = null;
    try {
      units = parseAmount(r.amount, decimals);
      if (units <= 0n) e.amount = 'amount must be more than zero';
    } catch (err) {
      e.amount = err instanceof AmountError ? err.message : String(err);
    }
    if (Object.keys(e).length) errors[r.id] = e;
    else outputs.push({ address: norm, units, label: r.label.trim(), subtractFee: r.subtractFee });
  }
  return { errors, outputs };
}

function Recipient({ app, profile, r, index, count, onChange, onRemove, onValidation, errors }) {
  const validation = useAddressValidation(app, profile, r.address);
  useEffect(() => onValidation(r.id, validation), [validation]);
  const set = (k) => (e) => onChange({ ...r, [k]: e.currentTarget.type === 'checkbox' ? e.currentTarget.checked : e.currentTarget.value });
  const onUri = (u) => {
    onChange({ ...r, address: u.address, amount: u.amount ?? r.amount, label: u.label ?? r.label });
    if (u.message) app.toast(`Payment request message: ${u.message}`, 'info', 8000);
  };
  return html`
    <fieldset class="card recipient" data-testid="recipient">
      <legend>Recipient ${count > 1 ? index + 1 : ''}</legend>
      <${Field} label="Pay to" id=${`addr-${r.id}`} error=${errors?.address && validation.status !== 'invalid' ? errors.address : null}>
        <${AddressInput} id=${`addr-${r.id}`} value=${r.address} validation=${validation}
          onInput=${(v) => onChange({ ...r, address: v })} onUri=${onUri} />
      <//>
      <${Field} label="Label" id=${`label-${r.id}`} hint="Saved in the wallet's address book">
        <input id=${`label-${r.id}`} value=${r.label} onInput=${set('label')} autocomplete="off" />
      <//>
      <${Field} label=${`Amount (${profile.ticker})`} id=${`amount-${r.id}`} error=${errors?.amount}>
        <input id=${`amount-${r.id}`} class="amount-input" inputmode="decimal" value=${r.amount} onInput=${set('amount')}
               autocomplete="off" placeholder=${(0).toFixed(profile.decimals)} />
      <//>
      <label class="check">
        <input type="checkbox" checked=${r.subtractFee} onChange=${set('subtractFee')} />
        Subtract fee from amount
      </label>
      ${count > 1 ? html`<button type="button" class="secondary small" onClick=${onRemove}>Remove recipient</button>` : null}
    </fieldset>`;
}

export function SendView({ app, state }) {
  const [recipients, setRecipients] = useState([blank()]);
  const validations = useRef({});
  const [, force] = useState(0);
  const [errors, setErrors] = useState({});
  const [confirm, setConfirm] = useState(null);
  const [result, setResult] = useState(null);
  const [reviewError, setReviewError] = useState(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  // Coin control selection: { inputs: [{txid, vout}], changeAddress } or null
  // for the wallet's own funding. Active only on the inherited-format path.
  const [coinControl, setCoinControl] = useState(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const p = state.profile;
  if (state.wallet === null) return html`<${NoWallet} state=${state} />`;

  const onValidation = (id, v) => { validations.current[id] = v; force((n) => n + 1); };
  const update = (i) => (r) => setRecipients((rs) => rs.map((x, k) => (k === i ? r : x)));
  const remove = (i) => () => setRecipients((rs) => rs.filter((_, k) => k !== i));
  const clear = () => { setRecipients([blank()]); setErrors({}); setResult(null); setCoinControl(null); };

  const review = async (e) => {
    e.preventDefault();
    if (reviewBusy) return;
    setReviewBusy(true);
    setReviewError(null);
    try {
    const native = p.features.nativeTransactions;
    const wallet = state.wallet;
    // Revalidate the captured address strings at review time. The debounced
    // UI verdict can lag a recent edit; it must never authorize a prior address.
    const reviewed = {};
    const nativePolicies = new Map();
    for (const r of recipients) {
      const address = r.address.trim();
      if (!address) continue;
      try {
        const res = await app.rpc.call('validateaddress', [address]);
        const valid = res.isvalid && (!native || (res.native === true &&
          typeof res.address === 'string' && res.address.toLowerCase() === address.toLowerCase()));
        if (valid && native) nativePolicies.set(res.address, res.scriptPubKey);
        reviewed[r.id] = valid
          ? { status: 'valid', message: '', normalized: res.address }
          : { status: 'invalid', message: 'not a valid address for this node' };
      } catch {
        reviewed[r.id] = { status: 'unknown', message: 'unable to verify address' };
      }
    }
    const { errors: errs, outputs } = checkRecipients(recipients, reviewed, p.decimals);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    if (native && !p.wallet.nativeSending) throw new Error('This node does not advertise native wallet sending. Upgrade Lotusd before sending native funds.');
    // The coin control change address is revalidated here, like the recipient
    // addresses above, so a stale debounced verdict never authorizes it.
    let cc = null;
    if (!native && coinControl?.inputs?.length) {
      let changeAddress = coinControl.changeAddress || '';
      if (changeAddress) {
        let verified = false;
        try {
          const res = await app.rpc.call('validateaddress', [changeAddress]);
          verified = res.isvalid === true &&
            (typeof res.address !== 'string' || res.address.toLowerCase() === changeAddress.toLowerCase());
          if (verified && typeof res.address === 'string') changeAddress = res.address;
        } catch {
          verified = false;
        }
        if (!verified) throw new Error('The change address is not a valid address for this node.');
      }
      cc = { inputs: coinControl.inputs, changeAddress };
    }
    // The native path reviews a funded PSBT and signs that exact document.
    // Legacy fee preview is best-effort and keeps the existing sendmany path.
    let fee = null;
    let feeError = null;
    let psbt = null;
    let nativeReview = null;
    if (native) {
      const funded = await app.rpc.call('walletcreatefundednativepsbt', [
        outputs.map((o) => ({ [o.address]: toRpc(o.units, p.decimals) })),
        outputs.flatMap((o, i) => (o.subtractFee ? [i] : [])),
      ], { wallet });
      if (typeof funded.psbt !== 'string' || !funded.psbt) throw new Error('Node did not return a funded native PSBT.');
      if (funded.fee === null || funded.fee === undefined) throw new Error('Node did not return the reviewed fee.');
      fee = fromRpc(funded.fee, p.decimals);
      if (fee < 0n) throw new Error('Node returned an invalid network fee.');
      if (!Array.isArray(funded.recipient_amounts) || funded.recipient_amounts.length !== outputs.length) throw new Error('Node did not return the reviewed recipient amounts.');
      let deducted = 0n;
      for (let i = 0; i < outputs.length; i++) {
        const output = outputs[i];
        const net = fromRpc(funded.recipient_amounts[i], p.decimals);
        if (net <= 0n || net > output.units || (!output.subtractFee && net !== output.units)) throw new Error('Node returned an invalid reviewed recipient amount.');
        output.netUnits = net;
        output.nativePolicy = nativePolicies.get(output.address);
        deducted += output.units - net;
      }
      if (deducted !== (outputs.some((o) => o.subtractFee) ? fee : 0n)) throw new Error('Reviewed amounts do not match the network fee.');
      nativeReview = await reviewNativePayment(app.rpc, p, wallet, funded, outputs);
      psbt = funded.psbt;
    } else try {
      const funded = await app.walletCall('walletcreatefundedpsbt', cc
        ? fundedPsbtParams(cc.inputs, outputs, p.decimals, cc.changeAddress)
        : [
          [],
          outputs.map((o) => ({ [o.address]: toRpc(o.units, p.decimals) })),
          0,
          { subtractFeeFromOutputs: outputs.flatMap((o, i) => (o.subtractFee ? [i] : [])) },
        ]);
      fee = fromRpc(funded.fee, p.decimals);
    } catch (err) {
      feeError = describeError(err);
    }
    const wi = state.walletInfo;
    setConfirm({ outputs, fee, feeError, psbt, nativeReview, cc, wallet, needsUnlock: wi?.unlocked_until !== undefined && Number(wi.unlocked_until) === 0 });
    } catch (err) { setReviewError(err); }
    finally { setReviewBusy(false); }
  };

  return html`
    <form class="send" onSubmit=${review} aria-label="Send">
      <h1>Send</h1>
      ${result ? html`
        <div class="card success" role="status" data-testid="send-result">
          <h2>Sent</h2>
          <p>Transaction <a href=${routeHash('tx', result.txid, state.wallet)} data-testid="sent-txid">${result.txid}</a></p>
          ${result.fee !== null ? html`<p>Fee paid: <${Amount} units=${result.fee} profile=${p} /></p>` : null}
          <button type="button" class="secondary" onClick=${clear}>New payment</button>
        </div>` : null}
      ${recipients.map((r, i) => html`
        <${Recipient} key=${r.id} app=${app} profile=${p} r=${r} index=${i} count=${recipients.length}
          onChange=${update(i)} onRemove=${remove(i)} onValidation=${onValidation} errors=${errors[r.id]} />`)}
      ${p.wallet.nativeSending ? html`<p class="muted">Native payments use confirmed funds. Wait for pending payments and change to confirm before spending them.</p>` : null}
      <${ErrorText} error=${reviewError} />
      <div class="actions">
        <button type="button" class="secondary" onClick=${() => setRecipients((rs) => [...rs, blank()])}>Add recipient</button>
        <button type="button" class="secondary" onClick=${clear}>Clear all</button>
        <button type="button" class="secondary" data-testid="open-inputs" onClick=${() => setDrawerOpen(true)}>Inputs...</button>
        <span class="spacer"></span>
        <span class="muted">${p.wallet.nativeSending ? 'Wallet balance:' : 'Available:'} <${Amount} value=${state.balances?.mine?.trusted} profile=${p} /></span>
        <button type="submit" disabled=${reviewBusy}>${reviewBusy ? 'Preparing…' : 'Review'}</button>
      </div>
      ${coinControl ? html`<p class="muted" data-testid="coin-control-summary">Coin control is on: ${coinControl.inputs.length} input${coinControl.inputs.length === 1 ? '' : 's'} selected${coinControl.changeAddress ? ', custom change address' : ''}.</p>` : null}
      ${confirm ? html`<${ConfirmSend} app=${app} state=${state} confirm=${confirm}
          onClose=${() => setConfirm(null)}
          onSent=${(r) => { setConfirm(null); setResult(r); setRecipients([blank()]); setErrors({}); app.refresh(); }} />` : null}
      ${drawerOpen ? html`<${CoinControlDrawer} app=${app} state=${state} applied=${coinControl}
          onApply=${setCoinControl} onClose=${() => setDrawerOpen(false)} />` : null}
    </form>`;
}

function ConfirmSend({ app, state, confirm, onClose, onSent }) {
  const p = state.profile;
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const total = confirm.outputs.reduce((s, o) => s + o.units, 0n);
  const anySubtract = confirm.outputs.some((o) => o.subtractFee);
  // Bind every native wallet call (including the eventual lock) to the wallet
  // whose transaction was reviewed, even if the selected wallet changes.
  const callWallet = confirm.psbt
    ? (method, params = []) => app.rpc.call(method, params, { wallet: confirm.wallet })
    : (method, params = []) => app.walletCall(method, params);

  const send = async () => {
    setBusy(true);
    setError(null);
    let unlocked = false;
    try {
      if (confirm.needsUnlock) {
        await callWallet('walletpassphrase', [passphrase, 60]);
        unlocked = true;
      }
      const amounts = {};
      for (const o of confirm.outputs) Object.defineProperty(amounts, o.address, { value: toRpc(o.units, p.decimals), enumerable: true });
      const subtract = confirm.outputs.filter((o) => o.subtractFee).map((o) => o.address);
      let txid;
      if (confirm.psbt) {
        const processed = await callWallet('walletprocesspsbt', [confirm.psbt, true, 'DEFAULT']);
        if (!processed.complete) throw new Error('The wallet could not fully sign the reviewed native payment.');
        const final = await app.rpc.call('finalizepsbt', [processed.psbt]);
        if (!final.complete || typeof final.hex !== 'string' || !final.hex) throw new Error('The reviewed native payment could not be finalized.');
        await verifyFinalNativePayment(app.rpc, final.hex, p.decimals, confirm.nativeReview);
        txid = await app.rpc.call('sendrawtransaction', [final.hex]);
        if (txid !== confirm.nativeReview.txid) {
          throw new Error('The node returned a different transaction ID. The payment status is unknown.');
        }
      } else if (confirm.cc) {
        // Coin control sends through `send` with the exact selected inputs and
        // change address; option names are snake_case on this daemon.
        txid = await callWallet('send', [amounts, sendOptions(confirm.cc.inputs, confirm.outputs, confirm.cc.changeAddress)]);
      } else {
        txid = await callWallet('sendmany', ['', amounts, null, null, subtract]);
      }
      for (const o of confirm.outputs) {
        if (o.label) await callWallet('setlabel', [o.address, o.label]).catch(() => {});
      }
      let fee = confirm.psbt ? confirm.fee : null;
      if (!confirm.psbt) try {
        const tx = await callWallet('gettransaction', [txid]);
        fee = -fromRpc(tx.fee, p.decimals);
      } catch {
        // the fee display is best effort
      }
      onSent({ txid, fee });
    } catch (e) {
      setError(e instanceof RpcError && e.code === RPC_WALLET_PASSPHRASE_INCORRECT ? new Error('The passphrase is incorrect.') : e);
    } finally {
      if (unlocked) await callWallet('walletlock').catch(() => {});
      setPassphrase('');
      setBusy(false);
    }
  };

  return html`
    <${Modal} title="Confirm payment" onClose=${busy ? null : onClose}>
      <table class="confirm-table">
        <tbody>
          ${confirm.outputs.map((o) => html`
            <tr><td class="mono wrap">${o.address}${o.label ? html`<div class="muted">${o.label}</div>` : null}</td>
                <td class="num"><${Amount} units=${o.netUnits ?? o.units} profile=${p} />${o.subtractFee ? html`<div class="muted">${o.netUnits !== undefined ? 'after fee' : 'minus fee'}</div>` : null}</td></tr>`)}
        </tbody>
        <tfoot>
          <tr><th>Fee</th><td class="num" data-testid="fee-preview">${confirm.fee !== null
            ? html`<${Amount} units=${confirm.fee} profile=${p} />`
            : html`<span class="muted" title=${confirm.feeError ?? ''}>calculated when sent</span>`}</td></tr>
          <tr><th>Total${anySubtract ? ' (fee included)' : ''}</th><td class="num"><${Amount}
            units=${anySubtract || confirm.fee === null ? total : total + confirm.fee} profile=${p} /></td></tr>
        </tfoot>
      </table>
      ${confirm.needsUnlock ? html`
        <${Field} label="Wallet passphrase" id="send-passphrase" hint="The wallet is unlocked for this payment only, then locked again.">
          <input id="send-passphrase" type="password" autocomplete="off" value=${passphrase}
                 onInput=${(e) => setPassphrase(e.currentTarget.value)} />
        <//>` : null}
      <${ErrorText} error=${error} />
      <div class="actions">
        <button type="button" class="secondary" onClick=${onClose} disabled=${busy}>Cancel</button>
        <button type="button" onClick=${send} disabled=${busy || (confirm.needsUnlock && !passphrase)} data-testid="confirm-send">
          ${busy ? 'Sending…' : 'Send'}</button>
      </div>
    <//>`;
}

/** The coin control drawer: the wallet's inputs with per-row lock toggles, and
 * on the inherited-format path only, manual selection and a custom change
 * address. Native funding picks confirmed inputs itself; locks exclude them. */
function CoinControlDrawer({ app, state, applied, onApply, onClose }) {
  const p = state.profile;
  const native = p.features.nativeTransactions;
  const wallet = state.wallet;
  const loaded = useAsync(() => loadInputs(app.rpc, p, wallet), []);
  const [sel, setSel] = useState(() => new Set((applied?.inputs ?? []).map(outpointKey)));
  const [change, setChange] = useState(applied?.changeAddress ?? '');
  const [lockError, setLockError] = useState(null);
  const [busy, setBusy] = useState(null);
  const changeValidation = useAddressValidation(app, p, change);
  const rows = loaded.value?.rows ?? [];
  const selected = rows.filter((r) => sel.has(outpointKey(r)) && r.selectable);
  const changeValid = !change.trim() || changeValidation.status === 'valid';
  const changeNeedsSelection = change.trim() !== '' && selected.length === 0;
  const immature = state.balances?.mine?.immature;
  let immatureUnits = null;
  if (immature !== undefined && immature !== null) {
    try { immatureUnits = fromRpc(immature, p.decimals) || null; } catch { immatureUnits = null; }
  }

  const toggleSelect = (row) => setSel((s) => {
    const next = new Set(s);
    const key = outpointKey(row);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const toggleLock = async (row) => {
    setLockError(null);
    setBusy(outpointKey(row));
    try {
      await lockInput(app.rpc, wallet, row);
      await loaded.reload();
    } catch (e) {
      setLockError(e);
    } finally {
      setBusy(null);
    }
  };

  const apply = () => {
    if (!changeValid || changeNeedsSelection) return;
    onApply(selected.length || change.trim()
      ? { inputs: selected.map(({ txid, vout }) => ({ txid, vout })), changeAddress: change.trim() }
      : null);
    onClose();
  };

  return html`
    <${Modal} title="Select inputs" wide onClose=${onClose}>
      <section class="coin-control" data-testid="coin-control">
        ${native
          ? html`<p class="muted" data-testid="coin-control-note">This node chooses confirmed inputs automatically for native payments. Locked inputs are excluded from funding.</p>`
          : html`<p class="muted" data-testid="coin-control-note">Select the inputs this payment spends, or leave everything unselected to let the wallet fund it automatically.</p>`}
        ${loaded.loading ? html`<${Spinner} />`
          : loaded.error ? html`<${ErrorText} error=${loaded.error} />`
          : rows.length === 0 ? html`<p class="muted">No inputs are available yet.</p>` : html`
        <table class="confirm-table">
          <thead><tr>
            ${native ? null : html`<th></th>`}
            <th>Amount</th><th>Confirmations</th><th>Address</th><th>Lock</th>
          </tr></thead>
          <tbody>
            ${rows.map((row) => html`
              <tr key=${outpointKey(row)} data-testid="utxo-row">
                ${native ? null : html`<td><input type="checkbox" data-testid="utxo-select" checked=${sel.has(outpointKey(row))}
                  disabled=${!row.selectable} onChange=${() => toggleSelect(row)}
                  aria-label=${`Select input ${row.address}`} /></td>`}
                <td class="num" data-testid="utxo-amount">${row.units === null
                  ? html`<span class="muted" data-testid="utxo-amount-unknown">unknown</span>`
                  : html`<${Amount} units=${row.units} profile=${p} />`}</td>
                <td class="num" data-testid="utxo-confirmations">${row.confirmations}</td>
                <td class="mono wrap">${row.address}${row.label ? html`<div class="muted">${row.label}</div>` : null}</td>
                <td><button type="button" class="secondary small" data-testid="utxo-lock"
                      aria-pressed=${row.locked ? 'true' : 'false'} disabled=${busy === outpointKey(row)}
                      onClick=${() => toggleLock(row)}>${row.locked ? 'Unlock' : 'Lock'}</button></td>
              </tr>`)}
          </tbody>
        </table>`}
        ${immatureUnits !== null ? html`<p class="muted" data-testid="immature-footnote">Immature balance: <${Amount} units=${immatureUnits} profile=${p} />. Mined funds still maturing cannot be selected yet.</p>` : null}
        ${!native ? html`
          <div data-testid="change-address">
            <${Field} label="Custom change address" id="cc-change" hint="Leave empty to let the wallet choose">
              <${AddressInput} id="cc-change" value=${change} validation=${changeValidation} onInput=${setChange} />
            <//>
          </div>
          ${changeNeedsSelection ? html`<p class="error" role="alert" data-testid="change-needs-inputs">Select at least one input when using a custom change address.</p>` : null}` : null}
        <${ErrorText} error=${lockError} />
        <div class="actions">
          <button type="button" class="secondary" onClick=${onClose}>Cancel</button>
          <button type="button" onClick=${apply} disabled=${!changeValid || changeNeedsSelection} data-testid="apply-inputs">Apply</button>
        </div>
      </section>
    <//>`;
}
