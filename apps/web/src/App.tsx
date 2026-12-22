import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { BUNDLE_SCHEMA, PATH_TITLES, verifyBundleOffline, verifyBundleText, type Bundle, type Classification, type OfflineVerify, type PathResult, type Status } from '@atropos/core';
import { collectBundle, horizonOnlyView, NETWORKS, parseTarget, VERSION, type HorizonOnlyView } from '@atropos/fetch';

type Net = 'mainnet' | 'testnet';

const PRESETS: { label: string; target: string; network: Net }[] = [
  { label: 'BLND', target: 'BLND:GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY', network: 'mainnet' },
  { label: 'USDT0', target: 'USDT0:GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q', network: 'mainnet' },
  { label: 'ZOMB', target: 'ZOMB:GBGMZVSIHG7QPMD2I7DYLNTYN3KSFEP47E32C7YCDGCWV4X5NLYVM3M7', network: 'mainnet' },
];

interface Sample {
  id: string;
  title: string;
  files: string[];
  blurb: string;
}

const REASON_HELP: Record<string, string> = {
  ACTIVE_SIGNERS: 'The issuer (or a G admin) can still sign at MED/HIGH: it can mint at will.',
  PREAUTH_OR_HASHX_SIGNER: 'Authority is reachable only through pre-auth-tx or hash(x) signers: something we cannot see from the ledger.',
  SAC_ADMIN_ACCOUNT: 'The SAC Admin is another G account that can still sign: SAC.mint works without the issuer.',
  DELEGATED_CONTRACT: 'Supply is governed by contract code (SAC admin is a contract, or a custom token). Programmable issuance by design, not a bug; Atropos does not audit WASM.',
  NONEXISTENT_ADMIN_CONTRACT: 'The SAC admin contract has no instance on-ledger.',
  NONEXISTENT_ADMIN_ACCOUNT: 'The SAC admin G address has no account: its key holder can create it and mint.',
  OPEN_ISSUER_OFFERS: 'The issuer has open sell offers of its own asset: anyone filling them mints new supply.',
  MERGED_ISSUER: 'The issuer account does not exist. Not "burned": its key holder can re-create it and mint.',
  ARCHIVED_OR_UNVERIFIABLE_SAC: 'SAC instance archived (anyone can restore it), admin unreadable, or "never deployed" not proven.',
  ISSUER_SAC_ALLOWANCES: 'A live SAC allowance from the issuer: transfer_from(spender, issuer, to) mints new supply even after the lock.',
  UNVERIFIABLE_SAC_ALLOWANCES: 'SAC allowances live in temporary storage and cannot be enumerated; RPC event retention (~7 days) is shorter than their max lifetime (~180 days). Absence cannot be proven yet.',
  EVIDENCE_INCOMPLETE: 'A required piece of evidence is missing or inconsistent: fail closed.',
};

const STATE_MARK: Record<string, string> = { closed: 'closed', open: 'OPEN', unknown: 'unknown', 'n/a': 'n/a' };

function download(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ------------------------------------------------------------------ shared views

// Never present the recorded result or a diagnostic re-derivation as a verified verdict.
function verifiedResult(v: OfflineVerify): Classification | null {
  return v.ok ? v.recomputed : null;
}

function VerdictBadge({ status, big }: { status: Status | 'INVALID'; big?: boolean }) {
  return <span className={`verdict v-${status.toLowerCase()} ${big ? 'big' : ''}`}>{status}</span>;
}

function PathTable({ paths }: { paths: PathResult[] }) {
  return (
    <table className="paths">
      <thead>
        <tr>
          <th>path</th>
          <th>state</th>
          <th>what it checks / what we found</th>
        </tr>
      </thead>
      <tbody>
        {paths.map((p) => (
          <tr key={p.id} className={`s-${p.state.replace('/', '')}`}>
            <td className="mono pid">{p.id}</td>
            <td>
              <span className={`state st-${p.state.replace('/', '')}`}>{STATE_MARK[p.state]}</span>
            </td>
            <td>
              <div className="ptitle">{PATH_TITLES[p.id]}</div>
              <div className="pdetail mono">{p.detail}</div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Reasons({ r }: { r: Classification }) {
  if (!r.reasons.length) return <p className="muted">Every mint path is closed or not applicable at the pinned ledger.</p>;
  return (
    <ul className="reasons">
      {r.reasons.map((x) => (
        <li key={`${x.path}:${x.code}`}>
          <span className="mono code">{x.code}</span> <span className="mono muted">[{x.path}]</span>
          <div className="rhelp">{REASON_HELP[x.code] ?? ''}</div>
        </li>
      ))}
    </ul>
  );
}

function DesignNote({ r }: { r: Classification }) {
  const codes = new Set(r.reasons.map((x) => x.code));
  const notes: ReactNode[] = [];
  if (codes.has('DELEGATED_CONTRACT'))
    notes.push(
      <p key="d">
        <b>Delegated issuance by design.</b> Supply is governed by contract code (e.g. BLND's emitter, USDT0's bridge). That is programmable issuance, not a bug or a vulnerability finding.
        Atropos does not audit WASM, so it never calls such an asset CAPPED.
      </p>,
    );
  if (codes.has('UNVERIFIABLE_SAC_ALLOWANCES'))
    notes.push(
      <p key="a">
        <b>{r.status === 'UNKNOWN' ? 'Why UNKNOWN and not CAPPED?' : 'P9 is also unknown.'}</b> An allowance granted by the issuer before its lock still mints after it (measured on testnet). Allowances cannot be enumerated, and public RPCs keep
        events for ~7 days while an allowance can live ~180 days. A <span className="mono">atropos ceremony</span> (lock the issuer before the SAC exists, record both transactions) closes this.
      </p>,
    );
  if (!notes.length) return null;
  return <div className="note">{notes}</div>;
}

function HorizonCompare({ hz, status }: { hz: HorizonOnlyView; status: Status }) {
  const atroposGreen = status === 'CAPPED';
  const row = (name: string, desc: string, v: { verdict: string; why: string }) => {
    const differs = v.verdict === 'green' && !atroposGreen;
    return (
      <tr key={name} className={differs ? 'fg' : ''}>
        <td className="mono">{name}</td>
        <td className="muted small">{desc}</td>
        <td>
          <span className={`hv hv-${v.verdict}`}>{v.verdict === 'green' ? 'looks capped' : 'can mint'}</span>
          {differs && <span className="fgtag" title="Horizon-only says capped, Atropos does not. Not a mint test: on-chain ground truth is measured only in the testnet benchmark.">differs from Horizon-only</span>}
        </td>
        <td className="mono small">{v.why}</td>
      </tr>
    );
  };
  const a = hz.account;
  return (
    <div className="card">
      <h3>Horizon-only vs Atropos</h3>
      <p className="muted small">
        What a checker sees from Horizon's <span className="mono">/accounts</span> record alone:{' '}
        {a.found ? (
          <span className="mono">
            master_weight={a.masterWeight} other_signers={a.otherSigners} thresholds={a.thresholds ? `${a.thresholds.low}/${a.thresholds.med}/${a.thresholds.high}` : '-'} issuer_sell_offers=
            {hz.issuerSellOffers ?? '?'}
          </span>
        ) : (
          <span className="mono">issuer account not found</span>
        )}
      </p>
      <table className="cmp">
        <tbody>
          {row('B0 naive', 'master_weight == 0', hz.b0)}
          {row('B1 strict', 'all signer weights vs MED/HIGH', hz.b1)}
          {row('B2 Horizon+', 'B1 + issuer offers, missing issuer = mintable', hz.b2)}
          <tr className="atr">
            <td className="mono">Atropos</td>
            <td className="muted small">P1–P9 from ledger XDR + SAC state + allowances</td>
            <td>
              <VerdictBadge status={status} />
            </td>
            <td />
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function BundleMeta({ b }: { b: Bundle }) {
  const t = b.target;
  return (
    <dl className="meta mono">
      <dt>target</dt>
      <dd>{t.input}</dd>
      {t.kind === 'asset' && (
        <>
          <dt>SAC</dt>
          <dd>{t.contractId}</dd>
        </>
      )}
      <dt>network</dt>
      <dd>{b.network.name}</dd>
      <dt>pinned ledger</dt>
      <dd>{b.pin.ledger}</dd>
      <dt>RPCs</dt>
      <dd>{b.pin.rpcs.map((r) => r.url.replace('https://', '')).join(', ')}</dd>
      <dt>evidence</dt>
      <dd>
        {b.evidence.entries.length} ledger entries, {b.evidence.sacDeploySimulation.length} deploy simulations, {b.evidence.offers.listedIds.length} listed offers,{' '}
        {b.evidence.allowanceScan ? `approve events scanned ${b.evidence.allowanceScan.startLedger}..${b.evidence.allowanceScan.endLedger}` : 'no event scan'}
        {b.evidence.ceremonyTxs?.length ? `, ceremony tx: ${b.evidence.ceremonyTxs.map((x) => `${x.role} @${x.ledger}`).join(', ')}` : ''}
      </dd>
      <dt>digest</dt>
      <dd className="break">sha256:{b.digest.value}</dd>
    </dl>
  );
}

// ------------------------------------------------------------------ live check

interface LiveResult {
  bundle: Bundle;
  hz: HorizonOnlyView | null;
  verify: OfflineVerify;
  ms: number;
}

function LiveCheck({ request, active, onSamples }: { request: { target: string; network: Net; n: number } | null; active: boolean; onSamples: () => void }) {
  const [input, setInput] = useState('');
  const [network, setNetwork] = useState<Net>('mainnet');
  const [phase, setPhase] = useState<'idle' | 'checking' | 'cancelled'>('idle');
  const busy = phase === 'checking';
  const [log, setLog] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<LiveResult | null>(null);
  const run = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    if (!run.current) return;
    run.current.abort();
    run.current = null;
    setPhase('cancelled');
  }, []);

  function reset() {
    cancel();
    setPhase('idle');
    setErr(null);
    setRes(null);
  }

  const check = useCallback(async (target: string, net: Net) => {
    run.current?.abort();
    run.current = new AbortController();
    const { signal } = run.current;
    setPhase('checking');
    setErr(null);
    setRes(null);
    setLog([]);
    const t0 = performance.now();
    const push = (m: string) => !signal.aborted && setLog((l) => [m, ...l.slice(0, 30)]);
    try {
      const parsed = parseTarget(target);
      push(`querying ${NETWORKS[net].rpcs.map((u) => u.replace('https://', '')).join(' + ')} (getLedgerEntries, simulateTransaction, getEvents) and Horizon…`);
      const bundle = await collectBundle(target, NETWORKS[net], { log: push, retries: 3, signal });
      if (signal.aborted) return;
      push(`pinned at ledger ${bundle.pin.ledger}; re-deriving offline…`);
      const verify = verifyBundleOffline(JSON.parse(JSON.stringify(bundle)));
      const asset = parsed.kind === 'asset' ? parsed : bundle.target.kind === 'asset' ? bundle.target : null;
      let hz: HorizonOnlyView | null = null;
      if (verifiedResult(verify) && asset) {
        push('checking Horizon for comparison…');
        hz = await horizonOnlyView(NETWORKS[net], asset, { retries: 2, log: push, signal }).catch(() => null);
      }
      if (signal.aborted) return;
      setRes({ bundle, hz, verify, ms: performance.now() - t0 });
      window.location.hash = `check=${encodeURIComponent(target)}&net=${net}`;
    } catch (e) {
      if (!signal.aborted) setErr((e as Error).message);
    } finally {
      if (!signal.aborted) {
        run.current = null;
        setPhase('idle');
      }
    }
  }, []);

  useEffect(() => () => run.current?.abort(), []);
  useEffect(() => {
    if (!active) cancel();
  }, [active, cancel]);

  useEffect(() => {
    if (!request) return;
    setInput(request.target);
    setNetwork(request.network);
    void check(request.target, request.network);
  }, [request, check]);

  return (
    <section className="panel">
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim()) void check(input.trim(), network);
        }}
      >
        <input className="target mono" value={input} onChange={(e) => { reset(); setInput(e.target.value); }} placeholder="CODE:GISSUER…  or  C… contract id" spellCheck={false} aria-label="asset or contract" />
        <div className="seg" role="group" aria-label="network">
          {(['mainnet', 'testnet'] as const).map((n) => (
            <button type="button" key={n} className={network === n ? 'on' : ''} onClick={() => { if (n !== network) reset(); setNetwork(n); }}>
              {n === 'mainnet' ? 'Mainnet' : 'Testnet'}
            </button>
          ))}
        </div>
        <button className="primary" disabled={busy || !input.trim()}>
          {busy ? 'checking…' : 'Check'}
        </button>
        {busy && <button type="button" onClick={cancel}>Cancel</button>}
      </form>
      <p className="muted small">
        Read-only in your browser. Mainnet requires 2 independent RPCs to agree byte-for-byte on each ledger entry. Horizon lists offers.{' '}
        <b className="c-unknown">UNKNOWN</b> means the evidence cannot establish a cap, not that minting is possible.
      </p>
      {busy && (
        <pre className="log" role="status" aria-live="polite">
          {log.join('\n') || 'starting…'}
        </pre>
      )}
      {phase === 'cancelled' && <p role="status">Check cancelled.</p>}
      {err && <div className="error" role="alert">error: {err}</div>}
      {res && <LiveResultView r={res} />}
      {(err || (res && !verifiedResult(res.verify))) && <button onClick={onSamples}>Try offline samples</button>}
    </section>
  );
}

function LiveResultView({ r }: { r: LiveResult }) {
  const b = r.bundle;
  const res = verifiedResult(r.verify);
  return (
    <div className="result">
      <div className="head">
        <VerdictBadge status={res?.status ?? 'INVALID'} big />
        <div>
          <div className="mono">{b.target.input}</div>
          <div className="muted small">
            {b.network.name} · pinned ledger {b.pin.ledger}{res && ` · exit ${res.exitCode}`} · {(r.ms / 1000).toFixed(1)} s · offline re-derivation {res ? 'PASS' : 'FAIL'}
          </div>
        </div>
        <button className="ghost" onClick={() => download(`atropos-${b.target.input.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40)}-${b.pin.ledger}.json`, b)}>
          {res ? 'Download bundle' : 'Download unverified bundle'} ({BUNDLE_SCHEMA})
        </button>
      </div>
      {res ? (
        <>
          <Reasons r={res} />
          <DesignNote r={res} />
          {r.hz && <HorizonCompare hz={r.hz} status={res.status} />}
          <div className="card">
            <h3>Mint paths P1–P9</h3>
            <PathTable paths={res.paths} />
          </div>
          <div className="card">
            <h3>Evidence</h3>
            <BundleMeta b={b} />
          </div>
        </>
      ) : (
        <div className="error" role="alert">Verification failed. No verdict or comparison is trusted. Download the bundle for offline diagnosis.</div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ offline verifier

interface OfflineItem {
  name: string;
  raw: unknown;
  v: OfflineVerify;
  ms: number;
  netRequests: number;
  parseError?: string;
}

function verifyCounted(name: string, text: string): OfflineItem {
  // Count network calls made while verifying (there should be none): wrap fetch for the duration.
  const orig = window.fetch;
  let n = 0;
  window.fetch = ((...a: Parameters<typeof fetch>) => {
    n++;
    return orig(...a);
  }) as typeof fetch;
  const t0 = performance.now();
  let v: OfflineVerify & { value: unknown };
  try {
    // Same path as the CLI: duplicate JSON property names are refused before JSON.parse; never throws.
    v = verifyBundleText(text);
  } finally {
    window.fetch = orig;
  }
  return { name, raw: v.value ?? null, v, ms: performance.now() - t0, netRequests: n };
}

function OfflineVerifier({ samples, load }: { samples: Sample[]; load: { id: string; n: number } | null }) {
  const [items, setItems] = useState<OfflineItem[]>([]);
  const [text, setText] = useState('');
  const [drag, setDrag] = useState(false);
  const [blurb, setBlurb] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const superseded = useRef<number | undefined>(undefined);

  function clearResult() {
    pending.current?.abort();
    setErr(null);
    setItems([]);
    setBlurb(null);
  }

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!load || load.n === superseded.current) return;
    const s = samples.find((x) => x.id === load.id);
    if (!s) return;
    clearResult();
    setText('');
    pending.current = new AbortController();
    const { signal } = pending.current;
    void (async () => {
      try {
        const texts = await Promise.all(s.files.map(async (f) => {
          const r = await fetch(`${import.meta.env.BASE_URL}samples/${f}`, { signal });
          if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
          return r.text();
        }));
        if (signal.aborted) return;
        const results = texts.map((t, i) => verifyCounted(s.files[i]!, t));
        if (results.every((item) => verifiedResult(item.v))) setBlurb(`${s.title}: ${s.blurb}`);
        setText(texts.length === 1 ? texts[0]! : '');
        setItems(results);
      } catch (e) {
        if (!signal.aborted) setErr((e as Error).message);
      }
    })();
  }, [load, samples]);

  function edit(value: string) {
    // Manual input also supersedes a preset still waiting for the sample index.
    superseded.current = load?.n;
    clearResult();
    setText(value);
  }

  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    edit('');
    pending.current = new AbortController();
    const { signal } = pending.current;
    try {
      const list = await Promise.all([...files].map(async (f) => ({ name: f.name, text: await f.text() })));
      if (!signal.aborted) setItems(list.map((f) => verifyCounted(f.name, f.text)));
    } catch (e) {
      if (!signal.aborted) setErr((e as Error).message);
    }
  };

  return (
    <section className="panel">
      <div
        className={`drop ${drag ? 'over' : ''}`}
        onDragOver={(e: DragEvent) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e: DragEvent) => {
          e.preventDefault();
          setDrag(false);
          void onFiles(e.dataTransfer.files);
        }}
      >
        <p>
          Drop one or more <span className="mono">{BUNDLE_SCHEMA}</span> JSON files here, or{' '}
          <label className="filepick">
            choose files
            <input type="file" accept="application/json,.json" multiple onChange={(e) => void onFiles(e.target.files)} />
          </label>
          , or paste below.
        </p>
        <textarea className="mono" value={text} onChange={(e) => edit(e.target.value)} placeholder='{"schema": "atropos.bundle/v2", …}' spellCheck={false} aria-label="bundle JSON" />
        <div className="row">
          <button
            className="primary"
            disabled={!text.trim()}
            onClick={() => {
              edit(text);
              setItems([verifyCounted('pasted bundle', text)]);
            }}
          >
            Verify offline
          </button>
          <span className="muted small">Schema check, RFC 8785 JCS + SHA-256 digest, XDR decoding and verdict re-derivation run in this tab. No network.</span>
        </div>
      </div>
      {err && <div className="error">error: {err}</div>}
      {blurb && <p className="blurb">{blurb}</p>}
      <div className={items.length > 1 ? 'grid2' : ''}>
        {items.map((it, i) => (
          <OfflineResult key={`${it.name}-${i}`} it={it} />
        ))}
      </div>
    </section>
  );
}

function Check({ ok, label, detail }: { ok: boolean; label: string; detail?: ReactNode }) {
  return (
    <li className={ok ? 'ok' : 'bad'}>
      <span className="tick">{ok ? '✓' : '✗'}</span> {label}
      {detail && <div className="small mono muted break">{detail}</div>}
    </li>
  );
}

function OfflineResult({ it }: { it: OfflineItem }) {
  const v = it.v;
  const b = it.raw as Partial<Bundle> | null;
  if (it.parseError) return <div className="error">{it.name}: not valid JSON ({it.parseError})</div>;
  const res = verifiedResult(v);
  const recorded = v.schemaOk ? b?.result?.status : null;
  const recomputed = v.recomputed?.status;
  return (
    <div className="result">
      <div className="head">
        <VerdictBadge status={res?.status ?? 'INVALID'} big />
        <div>
          <div className="mono">{it.name}</div>
          <div className="muted small">
            {v.schemaOk ? `${b?.target?.input} · ${b?.network?.name} · pinned ledger ${b?.pin?.ledger}` : 'not a valid bundle: nothing in it is trusted'}
            {!res && recomputed ? ` · re-derived ${recomputed} from unverified evidence (shown for diagnosis only)` : ''}
          </div>
        </div>
        <span className={`overall ${res ? 'ok' : 'bad'}`}>{res ? 'VERIFIED' : 'FAILED'}</span>
      </div>
      <ul className="checks">
        <Check ok={v.schemaOk} label={`schema ${BUNDLE_SCHEMA} (strict; duplicate JSON keys refused before parsing)`} detail={v.schemaErrors.length ? v.schemaErrors.join('; ') : undefined} />
        <Check ok={v.digestOk} label="SHA-256 over RFC 8785 JCS matches the recorded digest" detail={v.recomputedDigest ? `recomputed sha256:${v.recomputedDigest}${b?.digest?.value && b.digest.value !== v.recomputedDigest ? `\nrecorded   sha256:${b.digest.value}` : ''}` : undefined} />
        <Check ok={v.integrityErrors.length === 0 && v.schemaOk} label="evidence integrity (keys recomputed from XDR, nothing after the pin, ceremony tx hashes + meta)" detail={v.integrityErrors.length ? v.integrityErrors.join('; ') : undefined} />
        <Check ok={v.resultOk} label={`${res ? '' : 'Unverified diagnostics only: '}verdict re-derived in the browser: ${recomputed ?? '-'} (recorded ${recorded ?? '-'})`} />
        <Check ok={it.netRequests === 0} label={`network requests during verification: ${it.netRequests}`} detail={`${it.ms.toFixed(0)} ms`} />
      </ul>
      {v.recomputed && (
        <>
          {res && <Reasons r={res} />}
          {res && <DesignNote r={res} />}
          <details open={!!res}>
            <summary>Mint paths P1–P9 ({res ? 're-derived' : 'unverified diagnostics only'})</summary>
            <PathTable paths={v.recomputed.paths} />
          </details>
        </>
      )}
      {v.schemaOk && b && (
        <details>
          <summary>Evidence</summary>
          <BundleMeta b={b as Bundle} />
        </details>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ page

export function App() {
  const [mode, setMode] = useState<'live' | 'offline'>('live');
  const [samples, setSamples] = useState<Sample[]>([]);
  const [liveReq, setLiveReq] = useState<{ target: string; network: Net; n: number } | null>(null);
  const [sampleReq, setSampleReq] = useState<{ id: string; n: number } | null>(null);
  const counter = useRef(0);

  function openSample(id: string) {
    setMode('offline');
    setSampleReq({ id, n: ++counter.current });
    window.location.hash = `sample=${id}`;
  }

  useEffect(() => {
    fetch(`${import.meta.env.BASE_URL}samples/index.json`)
      .then((r) => r.json())
      .then((j: { samples: Sample[] }) => setSamples(j.samples))
      .catch(() => setSamples([]));
    const h = new URLSearchParams(window.location.hash.slice(1));
    const t = h.get('check');
    const n = h.get('net');
    const s = h.get('sample');
    if (s) {
      setMode('offline');
      setSampleReq({ id: s, n: ++counter.current });
    } else if (t) setLiveReq({ target: t, network: n === 'testnet' ? 'testnet' : 'mainnet', n: ++counter.current });
  }, []);

  return (
    <div className="page">
      <header>
        <div className="brand">
          <span className="logo" aria-hidden>
            Λ
          </span>
          <div>
            <h1>Atropos</h1>
            <p className="tag">Don't trust a locked issuer. Verify every mint path is cut.</p>
          </div>
        </div>
        <p className="lede">
          Atropos checks nine ways to create new supply. An open path means <b>MINTABLE</b>. If none is open but a path is unresolved, the result is <b className="c-unknown">UNKNOWN</b>.
          Only evidence that closes every applicable path earns <b className="c-capped">CAPPED</b>. Runs entirely in your browser.
        </p>
      </header>

      <nav className="presets" aria-label="presets">
        <span className="muted small">1-click:</span>
        {PRESETS.map((p) => (
          <button
            key={p.label}
            onClick={() => {
              setMode('live');
              setLiveReq({ target: p.target, network: p.network, n: ++counter.current });
            }}
          >
            {p.label} <span className="muted">(Mainnet)</span>
          </button>
        ))}
        {samples
          .filter((s) => s.id === 'demo-ab' || s.id === 'c21' || s.id === 'ceremony')
          .map((s) => (
            <button
              key={s.id}
              className="sample"
              onClick={() => openSample(s.id)}
            >
              {s.title} <span className="muted">(offline)</span>
            </button>
          ))}
      </nav>

      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={mode === 'live'} className={mode === 'live' ? 'on' : ''} onClick={() => setMode('live')}>
          Live Check
        </button>
        <button role="tab" aria-selected={mode === 'offline'} className={mode === 'offline' ? 'on' : ''} onClick={() => setMode('offline')}>
          Offline Bundle Verifier
        </button>
      </div>
      <div hidden={mode !== 'live'}>
        <LiveCheck request={liveReq} active={mode === 'live'} onSamples={() => openSample('demo-ab')} />
      </div>
      <div hidden={mode !== 'offline'}>
        <OfflineVerifier samples={samples} load={sampleReq} />
      </div>

      <footer>
        <h3>What this is, and what it is not</h3>
        <ul>
          <li>
            A bundle is <b>re-derivable evidence, not a cryptographic proof</b>. The pin is the highest ledger observed across sequential evidence groups, not an atomic snapshot. Anyone can
            re-derive the verdict offline (this page, or <span className="mono">atropos verify</span>) and re-fetch the same keys later (<span className="mono">atropos verify --online</span>).
          </li>
          <li>
            Trusted: that the RPCs returned real ledger state (mainnet needs two independent RPCs to agree byte-for-byte), Horizon's offer listing (only when the issuer has subentries), and RPC event
            retention. Atropos does not audit contract code. A contract admin leaves P8 unresolved; another open path can still make the asset MINTABLE.
          </li>
          <li>
            Clawback and freeze flags affect holders, not supply, and do not change the verdict. Future protocol changes may add mint paths.
          </li>
          <li className="muted">
            atropos {VERSION} · bundle schema {BUNDLE_SCHEMA} · exit codes CAPPED 0 / MINTABLE 10 / UNKNOWN 20
          </li>
        </ul>
      </footer>
    </div>
  );
}
