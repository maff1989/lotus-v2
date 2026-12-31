// PSBT view: paste or upload a base64 PSBT, read what the node decodes, and
// carry it through the wallet's own signing to a broadcast. The node accepts
// both formats on every call and the reply shape says which one arrived, so
// no pre-classification happens here; analyzepsbt is offered only for
// inherited-format documents, where it is defined.

import { html, useState } from '../vendor/htm-preact-standalone.mjs';
import { Amount, CopyButton, ErrorText, Field, Spinner, downloadBlob, formatBytes } from '../ui/components.js';
import {
  validatePsbtText, classifyDecode, legacySummary, nativeSummary, analyzeSummary,
  processOutcome, finalizeOutcome,
  decodePsbt, analyzePsbt, processWithWallet, finalizePsbt, broadcastHex,
} from '../lib/psbtview.js';
import { routeHash } from '../router.js';
import { NoWallet } from './overview.js';

/** Read a chosen file as text; the textarea keeps one source of truth. */
async function readFile(file) {
  if (!file) return '';
  return file.text();
}

/** "2 partial signatures" style note lines for one legacy input. */
function legacyInputNotes(row) {
  const notes = [];
  if (row.coinbase) notes.push('coinbase');
  if (row.partialSignatures) notes.push(`${row.partialSignatures} partial signature${row.partialSignatures === 1 ? '' : 's'}`);
  if (row.sighash !== null) notes.push(`sighash ${row.sighash}`);
  if (row.redeemScript) notes.push('redeem script present');
  if (row.hdKeypaths) notes.push(`${row.hdKeypaths} key path${row.hdKeypaths === 1 ? '' : 's'}`);
  if (row.finalWitness) notes.push('final witness');
  if (row.finalScriptSig) notes.push('final script');
  return notes;
}

function FeeValue({ fee, profile }) {
  if (fee === null || fee === undefined) return null;
  return typeof fee === 'bigint'
    ? html`<${Amount} units=${fee} profile=${profile} />`
    : html`<span class="mono">${fee}</span>`;
}

/** "missing 2 signatures" style summary of what an analysis still needs. */
function missingNote(missing) {
  const parts = [];
  if (missing.signatures) parts.push(`${missing.signatures} signature${missing.signatures === 1 ? '' : 's'}`);
  if (missing.pubkeys) parts.push(`${missing.pubkeys} public key${missing.pubkeys === 1 ? '' : 's'}`);
  if (missing.redeemScript) parts.push('the redeem script');
  return parts.length ? html` · missing ${parts.join(', ')}` : '';
}

export function PsbtView({ app, state }) {
  const p = state.profile;
  if (state.wallet === null) return html`<${NoWallet} state=${state} />`;

  const [text, setText] = useState('');
  const [hint, setHint] = useState(null);
  const [decoded, setDecoded] = useState(null); // { raw, kind, summary }
  const [analysis, setAnalysis] = useState(null);
  const [process, setProcess] = useState(null);
  const [final, setFinal] = useState(null);
  const [txid, setTxid] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  // One document at a time: decode, then the wallet's processed and finalized
  // versions replace it so exports and the next step always use the latest.
  const current = process?.psbt ?? final?.psbt ?? decoded?.raw?.psbt ?? null;
  const wallet = state.wallet;

  const reset = () => { setDecoded(null); setAnalysis(null); setProcess(null); setFinal(null); setTxid(null); setError(null); };

  const decode = async () => {
    const { psbt, error: invalid } = validatePsbtText(text);
    setHint(invalid);
    if (invalid) return;
    setBusy('decode');
    setError(null);
    try {
      const raw = await decodePsbt(app.rpc, psbt);
      const kind = classifyDecode(raw);
      if (!kind) throw new Error('The node returned a decoded PSBT this wallet could not read.');
      setDecoded({
        raw: { ...raw, psbt },
        kind,
        summary: kind === 'native' ? nativeSummary(raw) : legacySummary(raw, p.decimals),
      });
      setAnalysis(null);
      setProcess(null);
      setFinal(null);
      setTxid(null);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  const analyze = async () => {
    if (!current || decoded?.kind !== 'legacy') return;
    setBusy('analyze');
    setError(null);
    try {
      setAnalysis(analyzeSummary(await analyzePsbt(app.rpc, current), p.decimals));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  const runProcess = async () => {
    if (!current) return;
    setBusy('process');
    setError(null);
    try {
      const outcome = processOutcome(await processWithWallet(app.rpc, wallet, current));
      setProcess(outcome);
      setFinal(null);
      setTxid(null);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  const finalize = async () => {
    if (!current) return;
    setBusy('finalize');
    setError(null);
    try {
      const outcome = finalizeOutcome(await finalizePsbt(app.rpc, current));
      setFinal(outcome);
      setTxid(null);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  const broadcast = async () => {
    if (!final?.hex) return;
    setBusy('broadcast');
    setError(null);
    try {
      const id = await broadcastHex(app.rpc, final.hex);
      setTxid(id);
      app.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };

  const onFile = async (e) => {
    setHint(null);
    const value = await readFile(e.currentTarget.files[0]);
    setText(value);
    reset();
  };

  const editing = (value) => {
    setText(value);
    setHint(null);
    reset();
  };

  return html`
    <div class="psbt">
      <h1>PSBT</h1>
      <section class="card">
        <p class="muted">Paste a base64 PSBT or load a .psbt file. This node reads both payment formats; the view labels which one arrived.</p>
        <${Field} label="PSBT (base64)" id="psbt-text" hint="The document stays in this tab until you copy or download it.">
          <textarea id="psbt-text" class="mono" rows="6" spellcheck="false" autocomplete="off"
            value=${text} onInput=${(e) => editing(e.currentTarget.value)} data-testid="psbt-input" />
        <//>
        ${hint ? html`<p class="error" role="alert" data-testid="psbt-input-error">${hint}</p>` : null}
        <${Field} label="Load a .psbt file" id="psbt-file" hint="A plain-text base64 file">
          <input id="psbt-file" type="file" accept=".psbt,.b64,.txt,text/plain" onChange=${onFile} data-testid="psbt-file" />
        <//>
        <div class="actions">
          <button type="button" disabled=${busy !== null} onClick=${decode} data-testid="decode-psbt">
            ${busy === 'decode' ? 'Decoding…' : 'Decode'}</button>
        </div>
        <${ErrorText} error=${error} />
      </section>

      ${decoded ? html`<${DecodedPsbt} app=${app} profile=${p} wallet=${wallet} decoded=${decoded}
        analysis=${analysis} process=${process} final=${final} txid=${txid} busy=${busy}
        onAnalyze=${analyze} onProcess=${runProcess} onFinalize=${finalize} onBroadcast=${broadcast} />` : null}
      ${busy && !decoded ? html`<${Spinner} />` : null}
    </div>`;
}

function DecodedPsbt({ app, profile, wallet, decoded, analysis, process, final, txid, busy, onAnalyze, onProcess, onFinalize, onBroadcast }) {
  const { kind, summary, raw } = decoded;
  const current = process?.psbt ?? final?.psbt ?? raw.psbt;
  return html`
    <section class="card" data-testid="psbt-decoded">
      <h2 data-testid="psbt-format">${kind === 'native' ? 'Lotus PSBT' : 'Legacy PSBT'}</h2>
      <dl class="details" data-testid="psbt-header">
        ${kind === 'native' ? html`
          <dt>Format version</dt><dd class="mono">${summary.psbtVersion}</dd>
          ${summary.chainId !== null ? html`<dt>Chain id</dt><dd class="mono wrap">${summary.chainId}</dd>` : null}
          <dt>Transaction id</dt><dd class="mono wrap">${summary.txid ?? '–'}</dd>
          <dt>Template version</dt><dd>${summary.version ?? '–'}</dd>
          ${summary.lock !== null ? html`<dt>Lock</dt><dd class="mono">${summary.lock}</dd>` : null}`
        : html`
          <dt>Transaction id</dt><dd class="mono wrap">${summary.txid ?? '–'}</dd>
          <dt>Version</dt><dd>${summary.version ?? '–'}</dd>
          <dt>Locktime</dt><dd>${summary.locktime ?? '–'}</dd>`}
      </dl>

      <h3>Inputs</h3>
      <table class="confirm-table" data-testid="psbt-inputs">
        <tbody>
          ${summary.inputs.map((row) => html`
            <tr key=${row.outpoint} data-testid="psbt-input-row">
              <td class="mono wrap">${row.outpoint}</td>
              <td>${kind === 'native'
                ? html`sequence ${row.sequence} · path ${row.pathIndex} · ${row.witnessCount} witness${row.witnessCount === 1 ? '' : 'es'}`
                : html`sequence ${row.sequence}${legacyInputNotes(row).length ? html`<div class="muted">${legacyInputNotes(row).join(' · ')}</div>` : null}`}</td>
            </tr>`)}
          ${summary.inputs.length === 0 ? html`<tr><td class="muted">No inputs.</td></tr>` : null}
        </tbody>
      </table>

      <h3>Outputs</h3>
      <table class="confirm-table" data-testid="psbt-outputs">
        <tbody>
          ${summary.outputs.map((row, n) => html`
            <tr key=${n} data-testid="psbt-output-row">
              <td class="num">${kind === 'native'
                ? html`<${Amount} units=${row.atoms} profile=${profile} />`
                : typeof row.value === 'bigint' ? html`<${Amount} units=${row.value} profile=${profile} />`
                  : html`<span class="mono">${row.value}</span>`}</td>
              <td>${kind === 'native'
                ? html`${row.tokenId ? html`<span class="mono wrap">${row.tokenId}</span> token` : null}
                       ${row.stateRoot ? html`<div class="muted mono wrap" data-testid="psbt-state-root">${row.stateRoot}</div>` : null}
                       <div class="muted">flags ${row.flags} · ${row.branchCount} branch${row.branchCount === 1 ? '' : 'es'} · ${row.pathCount} path${row.pathCount === 1 ? '' : 's'}</div>`
                : html`<span class="mono wrap">${row.addresses.join(', ')}</span>
                       <div class="muted">${row.type ?? 'unknown script'}${row.reqSigs !== null && row.reqSigs > 1 ? html` · needs ${row.reqSigs} signatures` : ''}</div>`}</td>
            </tr>`)}
          ${summary.outputs.length === 0 ? html`<tr><td class="muted">No outputs.</td></tr>` : null}
        </tbody>
      </table>

      ${(summary.fee !== null && summary.fee !== undefined) ? html`<p data-testid="psbt-fee">Fee: <${FeeValue} fee=${summary.fee} profile=${profile} /></p>` : null}

      ${analysis ? html`<div data-testid="psbt-analysis" role="status">
        <h3>Analysis</h3>
        ${analysis.error ? html`<p class="error" role="alert">${analysis.error}</p>` : null}
        <p>Next step: <strong>${analysis.next ?? 'unknown'}</strong>${analysis.estimatedVsize !== null ? html` · estimated size ${analysis.estimatedVsize} vB` : null}${analysis.estimatedFeerate !== null ? html` · estimated feerate <span class="mono">${analysis.estimatedFeerate}</span>` : null}${(analysis.fee !== null && analysis.fee !== undefined) ? html` · fee <${FeeValue} fee=${analysis.fee} profile=${profile} />` : null}</p>
        ${analysis.inputs.length ? html`<ul>
          ${analysis.inputs.map((input, n) => html`<li key=${n} data-testid="psbt-analysis-input">
            input ${n + 1}: ${input.hasUtxo ? 'UTXO known' : 'UTXO missing'} · ${input.isFinal ? 'final' : html`next ${input.next ?? 'unknown'}`}${missingNote(input.missing)}
          </li>`)}
        </ul>` : null}
      </div>` : null}

      <details data-testid="psbt-raw">
        <summary>Technical details</summary>
        <pre class="raw wrap">${JSON.stringify(raw, null, 2)}</pre>
      </details>

      <div class="actions">
        <${CopyButton} text=${current} label="Copy base64" toast=${app.toast} testid="copy-psbt" />
        <button type="button" class="secondary" data-testid="download-psbt"
          onClick=${() => downloadBlob(new Blob([current], { type: 'application/octet-stream' }), 'transaction.psbt')}>
          Download .psbt file</button>
        ${kind === 'legacy' ? html`<button type="button" class="secondary" disabled=${busy !== null} onClick=${onAnalyze} data-testid="analyze-psbt">
          ${busy === 'analyze' ? 'Analyzing…' : 'Analyze'}</button>` : null}
        <span class="spacer"></span>
        <button type="button" disabled=${busy !== null || !current} onClick=${onProcess} data-testid="process-psbt">
          ${busy === 'process' ? 'Signing…' : 'Process with wallet'}</button>
        ${process?.complete ? html`<button type="button" class="secondary" disabled=${busy !== null} onClick=${onFinalize} data-testid="finalize-psbt">
          ${busy === 'finalize' ? 'Finalizing…' : 'Finalize'}</button>` : null}
        ${final?.complete && final.hex ? html`<button type="button" disabled=${busy !== null} onClick=${onBroadcast} data-testid="broadcast-psbt">
          ${busy === 'broadcast' ? 'Broadcasting…' : 'Broadcast'}</button>` : null}
      </div>

      ${process ? html`<div data-testid="psbt-process-result" role="status">
        ${process.complete ? html`<p class="success">Signed${process.signedSlots !== null ? html` — ${process.signedSlots} slot${process.signedSlots === 1 ? '' : 's'} signed by this wallet` : ''}.</p>`
          : html`<p class="muted">This wallet could not finish signing${process.signedSlots !== null ? html` — ${process.signedSlots} slot${process.signedSlots === 1 ? '' : 's'} signed` : ''}.</p>`}
        ${process.error ? html`<p class="error" role="alert" data-testid="psbt-process-error">${process.error}</p>` : null}
      </div>` : null}
      ${final ? html`<div data-testid="psbt-finalize-result" role="status">
        ${final.complete && final.hex ? html`<p class="success">Ready to broadcast — ${formatBytes(final.hex.length / 2)} transaction.</p>`
          : final.complete ? html`<p class="success">Finalized.</p>`
            : html`<p class="muted">Still not complete${final.error ? html`: ${final.error}` : '.'}</p>`}
      </div>` : null}
      ${txid ? html`<div class="card success" role="status" data-testid="psbt-broadcast-result">
        <p>Transaction <a href=${routeHash('tx', txid, wallet)} data-testid="psbt-txid">${txid}</a></p>
      </div>` : null}
    </section>`;
}
