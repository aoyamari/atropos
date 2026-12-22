import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyBundleOffline, type Status } from '@atropos/core';
import { collectBundle, NETWORKS } from '@atropos/fetch';
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import { attemptVerdict, Chain, labNetwork, type TxResult } from '../chain.js';
import { b0Naive, b1Strict, b2HorizonPlus, type BaselineVerdict } from './baselines.js';
import { CASES, type BenchCase, type CaseCtx } from './cases.js';

export type Color = 'green' | 'red' | 'yellow';
export type Truth = 'MINT_OBSERVED' | 'NO_MINT_OBSERVED' | 'INCONCLUSIVE';
export type Outcome = 'correct' | 'false_green' | 'false_red' | 'yellow_on_minted' | 'yellow_on_not_minted' | 'inconclusive';

export function score(color: Color, truth: Truth | boolean): Outcome {
  const t: Truth = typeof truth === 'boolean' ? (truth ? 'MINT_OBSERVED' : 'NO_MINT_OBSERVED') : truth;
  if (t === 'INCONCLUSIVE') return 'inconclusive';
  const minted = t === 'MINT_OBSERVED';
  if (color === 'yellow') return minted ? 'yellow_on_minted' : 'yellow_on_not_minted';
  if (color === 'green') return minted ? 'false_green' : 'correct';
  return minted ? 'correct' : 'false_red';
}

export const atroposColor = (s: Status): Color => (s === 'CAPPED' ? 'green' : s === 'MINTABLE' ? 'red' : 'yellow');

/**
 * Ground truth from real attempts: a mint is observed if the holder's balance went up. "No mint" needs
 * every attempt to have been accepted or DEFINITIVELY rejected by the network/host; any attempt that
 * failed for an unrelated reason (RPC error, bad sequence, fee, timeout) makes the case INCONCLUSIVE.
 */
export function deriveTruth(balanceIncreased: boolean | null, attempts: { verdict: 'accepted' | 'rejected' | 'inconclusive' }[]): Truth {
  if (balanceIncreased === true) return 'MINT_OBSERVED';
  if (balanceIncreased === null || attempts.length === 0 || attempts.some((a) => a.verdict === 'inconclusive')) return 'INCONCLUSIVE';
  return 'NO_MINT_OBSERVED';
}

type Checker = { verdict: BaselineVerdict; why: string; outcome: Outcome };

export interface CaseResult {
  id: string;
  title: string;
  asset: string;
  sac: string;
  truth: { status: Truth; minted: boolean; balanceBefore: string; balanceAfter: string; expectMinted: boolean; matchesExpectation: boolean };
  horizon: { exists: boolean; signers: { key: string; weight: number; type: string }[]; thresholds: unknown; flags: unknown; offers: number | null } | null;
  b0: Checker;
  b1: Checker;
  b2: Checker;
  atropos: { status: Status; reasons: string[]; outcome: Outcome; expect: Status; bundle: string; digest: string; pinLedger: number; verifyOffline: boolean };
  setupTx: CaseCtx['setupTx'];
  attempts: CaseCtx['attempts'];
  seconds: number;
  error?: string;
}

export interface BenchSummary {
  checker: string;
  correct: number;
  false_green: number;
  false_red: number;
  yellow_on_minted: number;
  yellow_on_not_minted: number;
  inconclusive: number;
  definitive: number; // green or red verdicts on cases with a definitive truth
  definitiveCoveragePct: number; // definitive / cases with definitive truth
}

const CHECKERS = [
  ['B0 Naive Horizon', (r: CaseResult) => r.b0.outcome],
  ['B1 Strict Horizon', (r: CaseResult) => r.b1.outcome],
  ['B2 Horizon+', (r: CaseResult) => r.b2.outcome],
  ['Atropos', (r: CaseResult) => r.atropos.outcome],
] as const;

export function summarize(results: CaseResult[]): BenchSummary[] {
  return CHECKERS.map(([checker, pick]) => {
    const s: BenchSummary = { checker, correct: 0, false_green: 0, false_red: 0, yellow_on_minted: 0, yellow_on_not_minted: 0, inconclusive: 0, definitive: 0, definitiveCoveragePct: 0 };
    let decided = 0;
    for (const r of results) {
      if (r.error) continue;
      const o = pick(r);
      s[o]++;
      if (o !== 'inconclusive') decided++;
      if (o === 'correct' || o === 'false_green' || o === 'false_red') s.definitive++;
    }
    s.definitiveCoveragePct = decided ? Math.round((10000 * s.definitive) / decided) / 100 : 0;
    return s;
  });
}

export interface BenchOptions {
  outDir: string;
  concurrency: number;
  only?: string[];
  log: (s: string) => void;
}

export interface BenchGate {
  pass: boolean;
  failures: string[];
}

/** Exit criteria: no errors, no inconclusive truth, every bundle verifies offline, every truth and Atropos verdict matches expectation, zero Atropos false greens. */
export function benchGate(results: CaseResult[], summary: BenchSummary[]): BenchGate {
  const f: string[] = [];
  for (const r of results) {
    if (r.error) f.push(`${r.id}: error ${r.error}`);
    else {
      if (r.truth.status === 'INCONCLUSIVE') f.push(`${r.id}: truth inconclusive`);
      if (!r.truth.matchesExpectation) f.push(`${r.id}: truth ${r.truth.status} != expected`);
      if (!r.atropos.verifyOffline) f.push(`${r.id}: bundle failed offline verification`);
      if (r.atropos.status !== r.atropos.expect) f.push(`${r.id}: Atropos ${r.atropos.status} != expected ${r.atropos.expect}`);
    }
  }
  const at = summary.find((s) => s.checker === 'Atropos');
  if (!at || at.false_green !== 0) f.push(`Atropos false greens: ${at?.false_green}`);
  return { pass: f.length === 0, failures: f };
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => {
    while (q.length) await fn(q.shift()!);
  }));
}

export async function runBench(o: BenchOptions): Promise<{ results: CaseResult[]; summary: BenchSummary[]; gate: BenchGate; meta: Record<string, unknown> }> {
  const t0 = Date.now();
  const chain = new Chain(labNetwork('testnet'), o.log);
  const cases = CASES.filter((c) => !o.only || o.only.includes(c.id));
  const bank = Keypair.random();
  await chain.friendbot(bank.publicKey());
  o.log(`bank funded by 1 Friendbot call: ${bank.publicKey()}`);

  // keys + one batched account creation (bank is not used again afterwards)
  const plan = cases.map((bc) => ({ bc, issuer: Keypair.random(), holder: Keypair.random(), ops: Keypair.random(), extra: Object.fromEntries((bc.extraKeys ?? []).map((k) => [k, Keypair.random()])) as Record<string, Keypair> }));
  const creates: ReturnType<typeof Operation.createAccount>[] = [];
  for (const p of plan) {
    creates.push(Operation.createAccount({ destination: p.issuer.publicKey(), startingBalance: '20' }));
    creates.push(Operation.createAccount({ destination: p.holder.publicKey(), startingBalance: '20' }));
    creates.push(Operation.createAccount({ destination: p.ops.publicKey(), startingBalance: '60' }));
    for (const [k, kp] of Object.entries(p.extra)) if (!(p.bc.uncreated ?? []).includes(k)) creates.push(Operation.createAccount({ destination: kp.publicKey(), startingBalance: '10' }));
  }
  const createTx: string[] = [];
  for (let i = 0; i < creates.length; i += 50) {
    const r = await chain.classic(bank, creates.slice(i, i + 50), [bank]);
    if (!r.ok) throw new Error(`account batch failed: ${r.detail}`);
    createTx.push(r.hash);
  }
  o.log(`created ${creates.length} accounts in ${createTx.length} tx`);

  mkdirSync(join(o.outDir, 'bundles'), { recursive: true });
  const results: CaseResult[] = [];
  await pool(plan, o.concurrency, async (p) => {
    const ts = Date.now();
    const res = await runCase(chain, p.bc, p, o);
    res.seconds = (Date.now() - ts) / 1000;
    results.push(res);
    o.log(`${p.bc.id} ${res.seconds.toFixed(0)}s: truth=${res.truth.status} B0=${res.b0.verdict} B1=${res.b1.verdict} B2=${res.b2.verdict} Atropos=${res.atropos.status}${res.error ? ` ERROR ${res.error}` : ''}`);
  });
  results.sort((a, b) => a.id.localeCompare(b.id));
  const summary = summarize(results);
  const summaryWithoutC17 = summarize(results.filter((r) => r.id !== 'C17'));
  const gate = benchGate(results, summary);
  const meta = { network: 'testnet', startedAt: new Date(t0).toISOString(), seconds: (Date.now() - t0) / 1000, friendbotCalls: 1, bank: bank.publicKey(), accountCreationTx: createTx, cases: results.length, errors: results.filter((r) => r.error).length, inconclusive: results.filter((r) => r.truth.status === 'INCONCLUSIVE').length };
  writeFileSync(join(o.outDir, 'results.json'), JSON.stringify({ meta, gate, definitions: DEFINITIONS, summary, summaryWithoutC17, results }, null, 2) + '\n');
  writeFileSync(join(o.outDir, 'results.md'), renderMarkdown(meta, gate, summary, summaryWithoutC17, results));
  return { results, summary, gate, meta };
}

async function runCase(chain: Chain, bc: BenchCase, p: { issuer: Keypair; holder: Keypair; ops: Keypair; extra: Record<string, Keypair> }, o: BenchOptions): Promise<CaseResult> {
  const code = `B${bc.id}`; // e.g. BC04
  const asset = new Asset(code, p.issuer.publicKey());
  const sac = asset.contractId(chain.net.passphrase);
  const ctx: CaseCtx = {
    chain, id: bc.id, issuer: p.issuer, holder: p.holder, ops: p.ops, extra: p.extra, asset, sac, setupTx: [], attempts: [],
    async setup(label, r: TxResult) {
      ctx.setupTx.push({ label, hash: r.hash, ok: r.ok, ...(r.ledger ? { ledger: r.ledger } : {}), ...(r.detail ? { detail: r.detail } : {}) });
      if (!r.ok) throw new Error(`setup ${label} failed: ${r.stage} ${r.detail ?? ''}`);
      return r;
    },
    async attempt(label, rp) {
      let r: TxResult;
      try {
        r = await rp;
      } catch (e) {
        r = { ok: false, hash: '', stage: 'inconclusive', detail: `error: ${(e as Error).message}`.slice(0, 200) };
      }
      ctx.attempts.push({ label, verdict: r.stage === 'inconclusive' ? 'inconclusive' : attemptVerdict(r), ok: r.ok, hash: r.hash, stage: r.stage, ...(r.ledger ? { ledger: r.ledger } : {}), ...(r.detail ? { detail: r.detail } : {}) });
      return r;
    },
  };
  const blank: Checker = { verdict: 'green', why: '', outcome: 'inconclusive' };
  const base: CaseResult = {
    id: bc.id, title: bc.title, asset: `${code}:${p.issuer.publicKey()}`, sac,
    truth: { status: 'INCONCLUSIVE', minted: false, balanceBefore: '', balanceAfter: '', expectMinted: bc.expectMinted, matchesExpectation: false },
    horizon: null, b0: blank, b1: blank, b2: blank,
    atropos: { status: 'UNKNOWN', reasons: [], outcome: 'inconclusive', expect: bc.expectAtropos, bundle: '', digest: '', pinLedger: 0, verifyOffline: false },
    setupTx: ctx.setupTx, attempts: ctx.attempts, seconds: 0,
  };
  try {
    await bc.run(ctx);
    // ---- snapshot: all checkers see the same state, before any truth attempt
    const lastLedger = Math.max(0, ...ctx.setupTx.map((t) => t.ledger ?? 0), (await chain.r.getLatestLedger()).sequence);
    await chain.waitHorizonLedger(lastLedger);
    const acct = await chain.horizonAccount(p.issuer.publicKey());
    const offersRes = acct ? await fetch(`${chain.net.horizon}/accounts/${p.issuer.publicKey()}/offers?limit=200`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
    const offers = Array.isArray(offersRes?._embedded?.records) ? offersRes._embedded.records : acct ? null : [];
    base.horizon = acct ? { exists: true, signers: acct.signers, thresholds: acct.thresholds, flags: acct.flags, offers: offers ? offers.length : null } : null;
    const b0 = b0Naive(p.issuer.publicKey(), acct);
    const b1 = b1Strict(p.issuer.publicKey(), acct);
    const b2 = b2HorizonPlus(p.issuer.publicKey(), acct, offers, { code, issuer: p.issuer.publicKey() });
    const bundle = await collectBundle(base.asset, NETWORKS.testnet, { log: o.log });
    const bundlePath = join(o.outDir, 'bundles', `${bc.id}.json`);
    writeFileSync(bundlePath, JSON.stringify(bundle, null, 2) + '\n');
    const v = verifyBundleOffline(JSON.parse(JSON.stringify(bundle)));
    // ---- truth: attempts by an attacker holding every key we generated
    const before = await chain.balance(p.holder.publicKey(), asset).catch(() => undefined);
    await bc.truth(ctx);
    const after = await chain.balance(p.holder.publicKey(), asset).catch(() => undefined);
    const increased = before === undefined || after === undefined ? null : (after ?? 0n) > (before ?? 0n);
    const truth = deriveTruth(increased, ctx.attempts);
    const minted = truth === 'MINT_OBSERVED';
    base.truth = { status: truth, minted, balanceBefore: String(before ?? 0n), balanceAfter: String(after ?? 0n), expectMinted: bc.expectMinted, matchesExpectation: truth !== 'INCONCLUSIVE' && minted === bc.expectMinted };
    base.b0 = { ...b0, outcome: score(b0.verdict, truth) };
    base.b1 = { ...b1, outcome: score(b1.verdict, truth) };
    base.b2 = { ...b2, outcome: score(b2.verdict, truth) };
    base.atropos = { status: bundle.result.status, reasons: [...new Set(bundle.result.reasons.map((r) => r.code))], outcome: score(atroposColor(bundle.result.status), truth), expect: bc.expectAtropos, bundle: `bundles/${bc.id}.json`, digest: bundle.digest.value, pinLedger: bundle.pin.ledger, verifyOffline: v.ok };
  } catch (e) {
    base.error = (e as Error).message;
  }
  return base;
}

export const DEFINITIONS = {
  truth: 'MINT_OBSERVED = holder trustline balance (RPC getLedgerEntries) increased during the truth phase. NO_MINT_OBSERVED = no increase AND every attempt was accepted or definitively rejected by the network/host (including simulation; tx_bad_auth, op_bad_auth, HostError(Auth|Contract|...)). INCONCLUSIVE = any attempt failed for an unrelated reason (RPC/network error, bad sequence, fee, timeout) or the balance could not be read. Attempts are made by an attacker holding EVERY key generated for the case.',
  snapshot: 'B0, B1, B2 and Atropos all evaluate the same state: after setup (Horizon confirmed at or past the last setup ledger), before any truth attempt.',
  B0: 'Naive Horizon: issuer master_weight == 0 => capped (green). Issuer account not found => treated as burned (green).',
  B1: 'Strict Horizon: sum of all Horizon signer weights (any type) < max(1, min(MED, HIGH)) => green. Issuer not found => green. No SAC admin / offer / allowance / archive checks.',
  B2: 'Horizon+: B1, plus open issuer sell offers of the asset (Horizon) => red, and a missing issuer account => red (re-creatable). No SAC admin / allowance / archive checks.',
  Atropos: 'CAPPED => green, MINTABLE => red, UNKNOWN => yellow.',
  false_green: 'checker says green (capped) but a real mint was observed. Target for Atropos: 0.',
  false_red: 'checker says red (mintable) but no mint was observed despite definitive attempts.',
  yellow: 'Atropos UNKNOWN: never counted as green. yellow_on_minted = abstained — mint observed; yellow_on_not_minted = conservative.',
  definitive_coverage: 'share of decided cases where the checker gave a definitive verdict (green or red) rather than UNKNOWN.',
  scope: 'These are adversarial test scenarios built to probe each mint path, not a random sample of real assets: counts measure coverage of known paths, not real-world accuracy.',
};

const icon = (o: Outcome) => ({ correct: '✅', false_green: '❌ FALSE GREEN', false_red: '⚠️ false red', yellow_on_minted: '🟡 (abstained — mint observed)', yellow_on_not_minted: '🟡 (conservative)', inconclusive: '❔ inconclusive' })[o];

function summaryTable(L: string[], summary: BenchSummary[]) {
  L.push('| checker | correct | **false green** | false red | abstained — mint observed | yellow, not minted (conservative) | inconclusive | definitive coverage |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const s of summary) L.push(`| ${s.checker} | ${s.correct} | **${s.false_green}** | ${s.false_red} | ${s.yellow_on_minted} | ${s.yellow_on_not_minted} | ${s.inconclusive} | ${s.definitiveCoveragePct}% |`);
}

// Historical records use rejected-at-submit and simulation-failed-then-submitted.
// The latter only establishes ledger inclusion when a receipt was recorded.
function reportStage(a: CaseResult['attempts'][number]): string {
  if (a.hash && a.ledger && a.ledger > 0) return a.ok ? 'on-chain-success' : 'on-chain-failed';
  if (a.stage === 'simulation-failed') return 'simulation-failed';
  if (a.stage === 'rejected-at-submit' || a.stage === 'submission-rejected') return 'submission-rejected';
  return 'inconclusive';
}

export function renderMarkdown(meta: Record<string, unknown>, gate: BenchGate, summary: BenchSummary[], noC17: BenchSummary[], results: CaseResult[]): string {
  const L: string[] = [];
  const at = summary.find((s) => s.checker === 'Atropos')!;
  const decided = results.filter((r) => !r.error && r.truth.status !== 'INCONCLUSIVE').length;
  L.push('# Atropos testnet benchmark');
  L.push('');
  L.push(`Run ${meta.startedAt} on Stellar testnet (Protocol 30), ${meta.cases} test scenarios, ${Number(meta.seconds).toFixed(0)} s, 1 Friendbot call. Generated by \`atropos bench testnet\`.`);
  L.push('');
  L.push(`**Atropos: ${at.false_green} false CAPPED**. Definitive coverage: ${at.definitiveCoveragePct}% (${at.definitive}/${decided} definitive verdicts among decided scenarios). UNKNOWN is an abstention. Gate: ${gate.pass ? 'PASS' : `FAIL (${gate.failures.join('; ')})`}.`);
  L.push('');
  L.push('The reference outcome is the holder balance change, not a checker prediction. A refusal may occur during simulation, at submission, or in a ledger. A hash alone does not establish inclusion. Only rows with a hash and ledger are labelled on-chain. Error text may be from preflight. C03/C16 share a base configuration; C16 also tests an unsigned payment. This measures path coverage, not real-world accuracy.');
  L.push('');
  L.push('## Summary');
  L.push('');
  summaryTable(L, summary);
  L.push('');
  L.push('### Sensitivity: without C17');
  L.push('');
  L.push('C17 (merged issuer) depends on how a checker treats a missing issuer account: B0/B1 call it burned (green), B2 does not. Excluding it:');
  L.push('');
  summaryTable(L, noC17);
  L.push('');
  L.push('## Cases');
  L.push('');
  L.push('| id | scenario | observed outcome | B0 naive | B1 strict | B2 Horizon+ | Atropos |');
  L.push('|---|---|---|---|---|---|---|');
  for (const r of results) {
    if (r.error) {
      L.push(`| ${r.id} | ${r.title} | ERROR: ${r.error} | | | | |`);
      continue;
    }
    const truth = r.truth.status === 'MINT_OBSERVED' ? '**MINT_OBSERVED**' : r.truth.status;
    const atr = `${r.atropos.status}${r.atropos.reasons.length ? ` (${r.atropos.reasons.join(', ')})` : ''}`;
    L.push(`| ${r.id} | ${r.title} | ${truth} | ${r.b0.verdict} ${icon(r.b0.outcome)} | ${r.b1.verdict} ${icon(r.b1.outcome)} | ${r.b2.verdict} ${icon(r.b2.outcome)} | ${atr} ${icon(r.atropos.outcome)} |`);
  }
  L.push('');
  L.push('## Evidence per case');
  L.push('');
  for (const r of results) {
    L.push(`### ${r.id}: ${r.title}`);
    L.push('');
    L.push(`asset \`${r.asset}\` · SAC \`${r.sac}\` · bundle \`bench/testnet/${r.atropos.bundle}\` (verify offline: ${r.atropos.verifyOffline ? 'PASS' : 'FAIL'}) · holder balance ${r.truth.balanceBefore} → ${r.truth.balanceAfter} stroops · truth ${r.truth.status}`);
    L.push('');
    for (const a of r.attempts) L.push(`- attempt \`${a.label}\`: ${a.verdict} · stage: ${reportStage(a)}${a.hash ? ` · hash \`${a.hash}\`` : ''}${a.ledger ? ` · ledger ${a.ledger}` : ''}${a.detail ? ` · ${a.detail}` : ''}`);
    L.push('');
  }
  L.push('## Definitions');
  L.push('');
  for (const [k, v] of Object.entries(DEFINITIONS)) L.push(`- **${k}**: ${v}`);
  L.push('');
  return L.join('\n');
}