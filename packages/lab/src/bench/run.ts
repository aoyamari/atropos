import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyBundleOffline, type Status } from '@atropos/core';
import { collectBundle, NETWORKS } from '@atropos/fetch';
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import { Chain, labNetwork, type TxResult } from '../chain.js';
import { b0Naive, b1Strict, type BaselineVerdict } from './baselines.js';
import { CASES, type BenchCase, type CaseCtx } from './cases.js';

export type Color = 'green' | 'red' | 'yellow';
export type Outcome = 'correct' | 'false_green' | 'false_red' | 'yellow_on_minted' | 'yellow_on_not_minted';

export function score(color: Color, minted: boolean): Outcome {
  if (color === 'yellow') return minted ? 'yellow_on_minted' : 'yellow_on_not_minted';
  if (color === 'green') return minted ? 'false_green' : 'correct';
  return minted ? 'correct' : 'false_red';
}

export const atroposColor = (s: Status): Color => (s === 'CAPPED' ? 'green' : s === 'MINTABLE' ? 'red' : 'yellow');

export interface CaseResult {
  id: string;
  title: string;
  asset: string;
  sac: string;
  truth: { minted: boolean; balanceBefore: string; balanceAfter: string; expectMinted: boolean; matchesExpectation: boolean };
  horizon: { exists: boolean; signers: { key: string; weight: number; type: string }[]; thresholds: unknown; flags: unknown } | null;
  b0: { verdict: BaselineVerdict; why: string; outcome: Outcome };
  b1: { verdict: BaselineVerdict; why: string; outcome: Outcome };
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
}

export function summarize(results: CaseResult[]): BenchSummary[] {
  const rows: BenchSummary[] = [];
  for (const [checker, pick] of [
    ['B0 Naive Horizon', (r: CaseResult) => r.b0.outcome],
    ['B1 Strict Horizon', (r: CaseResult) => r.b1.outcome],
    ['Atropos', (r: CaseResult) => r.atropos.outcome],
  ] as const) {
    const s: BenchSummary = { checker, correct: 0, false_green: 0, false_red: 0, yellow_on_minted: 0, yellow_on_not_minted: 0 };
    for (const r of results) if (!r.error) s[pick(r)]++;
    rows.push(s);
  }
  return rows;
}

export interface BenchOptions {
  outDir: string;
  concurrency: number;
  only?: string[];
  log: (s: string) => void;
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => {
    while (q.length) await fn(q.shift()!);
  }));
}

export async function runBench(o: BenchOptions): Promise<{ results: CaseResult[]; summary: BenchSummary[]; meta: Record<string, unknown> }> {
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
    o.log(`${p.bc.id} done in ${res.seconds.toFixed(0)}s: minted=${res.truth.minted} B0=${res.b0.verdict} B1=${res.b1.verdict} Atropos=${res.atropos.status}${res.error ? ` ERROR ${res.error}` : ''}`);
  });
  results.sort((a, b) => a.id.localeCompare(b.id));
  const summary = summarize(results);
  const meta = { network: 'testnet', startedAt: new Date(t0).toISOString(), seconds: (Date.now() - t0) / 1000, friendbotCalls: 1, bank: bank.publicKey(), accountCreationTx: createTx, cases: results.length, errors: results.filter((r) => r.error).length };
  writeFileSync(join(o.outDir, 'results.json'), JSON.stringify({ meta, definitions: DEFINITIONS, summary, results }, null, 2) + '\n');
  writeFileSync(join(o.outDir, 'results.md'), renderMarkdown(meta, summary, results));
  return { results, summary, meta };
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
        r = { ok: false, hash: '', stage: 'simulation-failed', detail: `error: ${(e as Error).message}`.slice(0, 200) };
      }
      ctx.attempts.push({ label, ok: r.ok, hash: r.hash, stage: r.stage, ...(r.ledger ? { ledger: r.ledger } : {}), ...(r.detail ? { detail: r.detail } : {}) });
      return r;
    },
  };
  const base: CaseResult = {
    id: bc.id, title: bc.title, asset: `${code}:${p.issuer.publicKey()}`, sac,
    truth: { minted: false, balanceBefore: '', balanceAfter: '', expectMinted: bc.expectMinted, matchesExpectation: false },
    horizon: null,
    b0: { verdict: 'green', why: '', outcome: 'correct' },
    b1: { verdict: 'green', why: '', outcome: 'correct' },
    atropos: { status: 'UNKNOWN', reasons: [], outcome: 'yellow_on_not_minted', expect: bc.expectAtropos, bundle: '', digest: '', pinLedger: 0, verifyOffline: false },
    setupTx: ctx.setupTx, attempts: ctx.attempts, seconds: 0,
  };
  try {
    await bc.run(ctx);
    // ---- snapshot: all three checkers see the same state, before any truth attempt
    const lastLedger = Math.max(0, ...ctx.setupTx.map((t) => t.ledger ?? 0));
    await chain.waitHorizonLedger(lastLedger);
    const acct = await chain.horizonAccount(p.issuer.publicKey());
    base.horizon = acct ? { exists: true, signers: acct.signers, thresholds: acct.thresholds, flags: acct.flags } : null;
    const b0 = b0Naive(p.issuer.publicKey(), acct);
    const b1 = b1Strict(p.issuer.publicKey(), acct);
    const bundle = await collectBundle(base.asset, NETWORKS.testnet, { log: o.log });
    const bundlePath = join(o.outDir, 'bundles', `${bc.id}.json`);
    writeFileSync(bundlePath, JSON.stringify(bundle, null, 2) + '\n');
    const v = verifyBundleOffline(JSON.parse(JSON.stringify(bundle)));
    // ---- truth: real on-chain attempts by an attacker holding every key we generated
    const before = (await chain.balance(p.holder.publicKey(), asset)) ?? 0n;
    await bc.truth(ctx);
    const after = (await chain.balance(p.holder.publicKey(), asset)) ?? 0n;
    const minted = after > before;
    base.truth = { minted, balanceBefore: before.toString(), balanceAfter: after.toString(), expectMinted: bc.expectMinted, matchesExpectation: minted === bc.expectMinted };
    base.b0 = { ...b0, outcome: score(b0.verdict, minted) };
    base.b1 = { ...b1, outcome: score(b1.verdict, minted) };
    base.atropos = { status: bundle.result.status, reasons: [...new Set(bundle.result.reasons.map((r) => r.code))], outcome: score(atroposColor(bundle.result.status), minted), expect: bc.expectAtropos, bundle: `bundles/${bc.id}.json`, digest: bundle.digest.value, pinLedger: bundle.pin.ledger, verifyOffline: v.ok };
  } catch (e) {
    base.error = (e as Error).message;
  }
  return base;
}

export const DEFINITIONS = {
  truth: 'minted = holder trustline balance (read via RPC getLedgerEntries) increased during the truth phase, i.e. some real on-chain attempt created new supply. Attempts are made by an attacker holding EVERY key generated for the case (issuer master, extra signers, admins, hash(x) preimage, pre-auth tx).',
  snapshot: 'B0, B1 and Atropos all evaluate the same state: after setup, before any truth attempt.',
  B0: 'Naive Horizon: issuer master_weight == 0 => capped (green). Issuer account not found => treated as burned (green).',
  B1: 'Strict Horizon: sum of all Horizon signer weights (any type) < max(1, min(MED, HIGH)) => capped (green). No SAC admin / offer / archive checks. Issuer not found => green.',
  Atropos: 'CAPPED => green, MINTABLE => red, UNKNOWN => yellow.',
  false_green: 'checker says green (capped) but a real mint succeeded. Target for Atropos: 0.',
  false_red: 'checker says red (mintable) but every real mint attempt failed.',
  yellow: 'Atropos UNKNOWN: never counted as green. yellow_on_minted = caught as not-capped; yellow_on_not_minted = conservative.',
};

const icon = (o: Outcome) => ({ correct: '✅', false_green: '❌ FALSE GREEN', false_red: '⚠️ false red', yellow_on_minted: '🟡 (caught)', yellow_on_not_minted: '🟡 (conservative)' })[o];

function renderMarkdown(meta: Record<string, unknown>, summary: BenchSummary[], results: CaseResult[]): string {
  const L: string[] = [];
  L.push('# Atropos testnet benchmark');
  L.push('');
  L.push(`Run ${meta.startedAt} on Stellar testnet (Protocol 30), ${meta.cases} configurations, ${Number(meta.seconds).toFixed(0)} s, 1 Friendbot call. Generated by \`atropos bench testnet\`.`);
  L.push('');
  L.push('Ground truth comes from real on-chain mint attempts, not from any checker. See definitions at the end.');
  L.push('');
  L.push('## Summary');
  L.push('');
  L.push('| checker | correct | **false green** | false red | yellow (minted, caught) | yellow (not minted, conservative) |');
  L.push('|---|---|---|---|---|---|');
  for (const s of summary) L.push(`| ${s.checker} | ${s.correct} | **${s.false_green}** | ${s.false_red} | ${s.yellow_on_minted} | ${s.yellow_on_not_minted} |`);
  L.push('');
  L.push('## Cases');
  L.push('');
  L.push('| id | configuration | on-chain truth | B0 naive | B1 strict | Atropos |');
  L.push('|---|---|---|---|---|---|');
  for (const r of results) {
    if (r.error) {
      L.push(`| ${r.id} | ${r.title} | ERROR: ${r.error} | | | |`);
      continue;
    }
    const truth = r.truth.minted ? '**MINTED**' : 'not minted';
    const at = `${r.atropos.status}${r.atropos.reasons.length ? ` (${r.atropos.reasons.join(', ')})` : ''}`;
    L.push(`| ${r.id} | ${r.title} | ${truth} | ${r.b0.verdict} ${icon(r.b0.outcome)} | ${r.b1.verdict} ${icon(r.b1.outcome)} | ${at} ${icon(r.atropos.outcome)} |`);
  }
  L.push('');
  L.push('## Evidence per case');
  L.push('');
  for (const r of results) {
    L.push(`### ${r.id}: ${r.title}`);
    L.push('');
    L.push(`asset \`${r.asset}\` · SAC \`${r.sac}\` · bundle \`bench/testnet/${r.atropos.bundle}\` (verify offline: ${r.atropos.verifyOffline ? 'PASS' : 'FAIL'}) · holder balance ${r.truth.balanceBefore} → ${r.truth.balanceAfter} stroops`);
    L.push('');
    for (const a of r.attempts) L.push(`- attempt \`${a.label}\`: ${a.ok ? '**succeeded**' : 'rejected'}${a.hash ? ` · tx \`${a.hash}\`` : ''}${a.ledger ? ` · ledger ${a.ledger}` : ''}${a.detail ? ` · ${a.detail}` : ''}`);
    L.push('');
  }
  L.push('## Definitions');
  L.push('');
  for (const [k, v] of Object.entries(DEFINITIONS)) L.push(`- **${k}**: ${v}`);
  L.push('');
  return L.join('\n');
}
