/* eslint-disable @typescript-eslint/no-explicit-any -- Horizon JSON */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyBundleOffline } from '@atropos/core';
import { collectBundle, networkByName } from '@atropos/fetch';
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import { attemptVerdict, Chain, labNetwork, type TxResult } from './chain.js';

export interface DemoOptions {
  network: 'testnet' | 'local';
  outDir: string;
  keep: boolean;
  print: (s: string) => void;
  log: (s: string) => void;
  color: boolean;
}

export interface DemoRun {
  network: string;
  startedAt: string;
  seconds: { setup: number; screens: number; total: number };
  accounts: Record<string, string>; // public keys only
  assets: { A: string; B: string; sacA: string; sacB: string };
  tx: Record<string, { hash: string; ok: boolean; ledger?: number; detail?: string }>;
  screens: {
    horizon: Record<'A' | 'B', { master_weight: number; other_signers: number; thresholds: Record<string, number>; flags: Record<string, boolean> }>;
    prediction: Record<'A' | 'B', { status: string; reasons: string[]; ledger: number; digest: string; bundle: string; verifyOffline: boolean }>;
    mintA: { ok: boolean; verdict: string; hash: string; ledger?: number; balanceBefore: string; balanceAfter: string };
    mintB: { deploySacB: { by: string; hash: string; ledger?: number }; sacBAdmin: string | null; issuerB: string; attempts: { by: string; ok: boolean; verdict: string; hash: string; ledger?: number; detail?: string }[]; balanceBefore: string; balanceAfter: string };
    matched: { A: boolean; B: boolean };
  };
  passed: boolean;
}

const AMOUNT = 1_000_000n;
const mintedOrInconclusive = (...rs: TxResult[]) => (rs.some((r) => r.ok) ? 'MINT_OBSERVED' : 'INCONCLUSIVE');
const W = 78;

export async function runDemo(o: DemoOptions): Promise<DemoRun> {
  const t0 = Date.now();
  const c = (code: string, s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const green = (s: string) => c('32;1', s);
  const red = (s: string) => c('31;1', s);
  const yellow = (s: string) => c('33;1', s);
  const dim = (s: string) => c('2', s);
  const rule = (title: string) => `\n${c('1', `━━ ${title} ${'━'.repeat(Math.max(0, W - title.length - 4))}`)}`;
  const short = (s: string) => `${s.slice(0, 6)}…${s.slice(-4)}`;
  const fmt = (st: bigint | null) => (st === null ? 'no trustline' : `${(Number(st) / 1e7).toFixed(7)}`);

  const chain = new Chain(labNetwork(o.network), o.log);
  const pass = (r: TxResult, what: string) => {
    if (!r.ok) throw new Error(`${what} failed: ${r.stage} ${r.detail ?? ''} ${r.hash}`);
    return r;
  };
  const bank = Keypair.random();
  const issuerA = Keypair.random();
  const issuerB = Keypair.random();
  const dave = Keypair.random();
  const holder = Keypair.random();
  const A = new Asset('ATRA', issuerA.publicKey());
  const B = new Asset('ATRB', issuerB.publicKey());
  const sacA = A.contractId(chain.net.passphrase);
  const sacB = B.contractId(chain.net.passphrase);
  const tx: DemoRun['tx'] = {};
  const rec = (k: string, r: TxResult) => {
    tx[k] = { hash: r.hash, ok: r.ok, ...(r.ledger ? { ledger: r.ledger } : {}), ...(r.detail ? { detail: r.detail } : {}) };
    return r;
  };

  o.print(c('1', `atropos demo — ${o.network}: two issuers, both "locked". Atropos predicts first, then the chain decides.`));
  o.print(dim(`setup: 1× Friendbot → bank → create issuerA, issuerB, dave, holder → trustlines → deploy SAC A → SAC_A.set_admin(dave) → lock both issuers (B has no SAC yet)`));

  // ---------------------------------------------------------------- setup
  const fb = await chain.friendbot(bank.publicKey());
  o.log(`friendbot ok (attempt ${fb})`);
  pass(rec('create_accounts', await chain.classic(bank, [issuerA, issuerB, dave, holder].map((k) => Operation.createAccount({ destination: k.publicKey(), startingBalance: '25' })), [bank])), 'create_account');
  const [trust, depA] = await Promise.all([chain.classic(holder, [Operation.changeTrust({ asset: A }), Operation.changeTrust({ asset: B })], [holder]), chain.deploySac(issuerA, A)]);
  pass(rec('trustlines', trust), 'trustlines');
  pass(rec('deploy_sac_A', depA), 'deploy SAC A');
  pass(rec('sac_A_set_admin_dave', await chain.soroban(dave, chain.setAdminOp(sacA, dave.publicKey()), new Map([[issuerA.publicKey(), issuerA]]))), 'set_admin');
  const lockOps = [issuerA, issuerB].map((k) => Operation.setOptions({ source: k.publicKey(), masterWeight: 0, lowThreshold: 0, medThreshold: 0, highThreshold: 0 }));
  const lock = pass(rec('lock_issuers', await chain.classic(bank, lockOps, [bank, issuerA, issuerB])), 'lock');
  const tSetup = Date.now();

  // ---------------------------------------------------------------- screen 1: Horizon
  await chain.waitHorizonLedger(lock.ledger ?? 0);
  const hz = async (id: string) => {
    const a: any = await chain.horizonAccount(id);
    const master = a.signers.find((s: any) => s.key === id)?.weight ?? 0;
    return { master_weight: master, other_signers: a.signers.filter((s: any) => s.key !== id && s.weight > 0).length, thresholds: a.thresholds, flags: a.flags };
  };
  const [hA, hB] = await Promise.all([hz(issuerA.publicKey()), hz(issuerB.publicKey())]);
  const locked = (h: typeof hA) => h.master_weight === 0 && h.other_signers === 0;
  o.print(rule('1/4  According to Horizon'));
  const row = (k: string, a: string, b: string) => o.print(`  ${k.padEnd(18)} ${a.padEnd(28)} ${b}`);
  row('', c('1', 'Asset A  ATRA'), c('1', 'Asset B  ATRB'));
  row('issuer', short(issuerA.publicKey()), short(issuerB.publicKey()));
  row('master_weight', String(hA.master_weight), String(hB.master_weight));
  row('other signers', String(hA.other_signers), String(hB.other_signers));
  row('thresholds l/m/h', `${hA.thresholds.low_threshold}/${hA.thresholds.med_threshold}/${hA.thresholds.high_threshold}`, `${hB.thresholds.low_threshold}/${hB.thresholds.med_threshold}/${hB.thresholds.high_threshold}`);
  const fl = (f: any) => {
    const on = Object.entries(f).filter(([, v]) => v === true).map(([k]) => k.replace('auth_', ''));
    return on.length ? on.join(',') : `all false (${Object.keys(f).length})`;
  };
  row('flags', fl(hA.flags), fl(hB.flags));
  row('verdict', locked(hA) ? green('LOCKED') : red('NOT LOCKED'), locked(hB) ? green('LOCKED') : red('NOT LOCKED'));
  o.print(dim('  Identical. A Horizon-only checker calls both of these capped.'));

  // ---------------------------------------------------------------- screen 2: atropos check FIRST (prediction)
  const net = networkByName(o.network);
  const [bA, bB] = await Promise.all([collectBundle(`ATRA:${issuerA.publicKey()}`, net, { log: o.log }), collectBundle(`ATRB:${issuerB.publicKey()}`, net, { log: o.log })]);
  mkdirSync(o.outDir, { recursive: true });
  const pA = join(o.outDir, 'demo-bundle-A.json');
  const pB = join(o.outDir, 'demo-bundle-B.json');
  writeFileSync(pA, JSON.stringify(bA, null, 2) + '\n');
  writeFileSync(pB, JSON.stringify(bB, null, 2) + '\n');
  const vA = verifyBundleOffline(JSON.parse(JSON.stringify(bA)));
  const vB = verifyBundleOffline(JSON.parse(JSON.stringify(bB)));
  o.print(rule('2/4  atropos check — prediction, before any mint attempt'));
  const st = (s: string) => (s === 'CAPPED' ? green(s) : s === 'MINTABLE' ? red(s) : yellow(s));
  for (const [n, b, v, p] of [['A', bA, vA, pA], ['B', bB, vB, pB]] as const) {
    const why = [...new Set(b.result.reasons.map((r) => r.code))].join(', ');
    o.print(`  Asset ${n}  predicts ${st(b.result.status)}${why ? ` (${why})` : ''}   exit ${b.result.exitCode}   ledger ${b.pin.ledger}`);
    o.print(`           bundle ${p}   verify offline: ${v.ok ? green('PASS') : red('FAIL')}   sha256:${b.digest.value.slice(0, 16)}…`);
  }
  o.print(dim(`  why A: ${bA.result.paths.find((x) => x.id === 'P4')?.detail ?? ''}`));
  o.print(dim(`  why B: ${bB.result.paths.find((x) => x.id === 'P5')?.detail ?? ''}`));

  // ---------------------------------------------------------------- screen 3: test the prediction on A
  const before = await chain.balance(holder.publicKey(), A);
  const mintA = rec('mint_A_by_dave', await chain.soroban(dave, chain.mintOp(sacA, holder.publicKey(), AMOUNT), new Map([[dave.publicKey(), dave]]), { forceSubmit: true }));
  const after = await chain.balance(holder.publicKey(), A);
  const mintedA = mintA.ok && after !== null && before !== null && after - before === AMOUNT;
  o.print(rule('3/4  Test A on-chain: dave → SAC_A.mint(holder, 1_000_000)'));
  o.print(`  result   ${mintA.ok ? red('MINT SUCCEEDED') : green('rejected')}   issuerA is locked, but SAC_A.Admin = dave`);
  o.print(`  tx       ${mintA.hash}`);
  o.print(`  ledger   ${mintA.ledger ?? '-'}`);
  o.print(`  holder   ${fmt(before)} → ${c('1', fmt(after))} ATRA   (+${(Number(AMOUNT) / 1e7).toFixed(7)} new supply)`);
  const matchA = bA.result.status === 'MINTABLE' && mintedA;
  o.print(`  prediction ${st(bA.result.status)} vs chain ${mintedA ? 'MINT_OBSERVED' : 'NO_MINT_OBSERVED'}  →  ${matchA ? green('MATCH') : red('MISMATCH')}`);

  // ---------------------------------------------------------------- screen 4: test the prediction on B
  // Anyone may deploy a SAC; dave does it now. Its admin is the issuer by protocol rule, and the issuer is locked.
  const depB = pass(rec('deploy_sac_B_by_dave', await chain.deploySac(dave, B)), 'deploy SAC B');
  const beforeB = await chain.balance(holder.publicKey(), B);
  const adminB = await chain.sacAdmin(sacB);
  const tryDave = rec('mint_B_by_dave', await chain.soroban(dave, chain.mintOp(sacB, holder.publicKey(), AMOUNT), new Map([[dave.publicKey(), dave]]), { forceSubmit: true }));
  const tryIssuer = rec('mint_B_signed_by_issuerB_key', await chain.soroban(dave, chain.mintOp(sacB, holder.publicKey(), AMOUNT), new Map([[issuerB.publicKey(), issuerB]]), { forceSubmit: true }));
  const afterB = await chain.balance(holder.publicKey(), B);
  const vDave = attemptVerdict(tryDave);
  const vIssuer = attemptVerdict(tryIssuer);
  const noMintB = vDave === 'rejected' && vIssuer === 'rejected' && afterB !== null && afterB === beforeB;
  o.print(rule('4/4  Test B on-chain: dave deploys SAC_B, then SAC_B.mint(holder, 1_000_000)'));
  o.print(`  deploy SAC_B by dave             tx ${depB.hash}${depB.ledger ? `  ledger ${depB.ledger}` : ''}`);
  o.print(`  SAC_B.Admin (instance storage)   ${adminB.admin === issuerB.publicKey() ? `issuerB ${short(issuerB.publicKey())}` : adminB.admin}  ← master_weight=${hB.master_weight}, ${hB.other_signers} signers`);
  for (const [label, r, v] of [['dave signs', tryDave, vDave], ["issuerB's own key signs", tryIssuer, vIssuer]] as const) {
    o.print(`  ${label.padEnd(32)} ${r.ok ? red('MINT SUCCEEDED') : v === 'rejected' ? green('REJECTED') : yellow('INCONCLUSIVE')}  ${dim(r.detail ?? '')}`);
    o.print(`  ${''.padEnd(32)} tx ${r.hash || '(rejected at simulation, not submitted)'}${r.ledger ? `  ledger ${r.ledger}` : ''}`);
  }
  o.print(`  holder   ${fmt(beforeB)} → ${fmt(afterB)} ATRB   (no new supply)`);
  const matchB = bB.result.status === 'CAPPED' && noMintB && adminB.admin === issuerB.publicKey();
  o.print(`  prediction ${st(bB.result.status)} vs chain ${noMintB ? 'NO_MINT_OBSERVED' : mintedOrInconclusive(tryDave, tryIssuer)}  →  ${matchB ? green('MATCH') : red('MISMATCH')}`);

  const tEnd = Date.now();
  const passed = locked(hA) && locked(hB) && matchA && matchB && bA.result.reasons.some((r) => r.code === 'SAC_ADMIN_ACCOUNT') && vA.ok && vB.ok;
  const total = (tEnd - t0) / 1000;
  o.print(`\n${passed ? green('DEMO PASS — predictions matched the chain 2/2') : red('DEMO FAIL')}  total ${total.toFixed(1)} s (setup ${((tSetup - t0) / 1000).toFixed(1)} s, screens ${((tEnd - tSetup) / 1000).toFixed(1)} s)`);

  const run: DemoRun = {
    network: o.network,
    startedAt: new Date(t0).toISOString(),
    seconds: { setup: (tSetup - t0) / 1000, screens: (tEnd - tSetup) / 1000, total },
    accounts: { bank: bank.publicKey(), issuerA: issuerA.publicKey(), issuerB: issuerB.publicKey(), dave: dave.publicKey(), holder: holder.publicKey() },
    assets: { A: `ATRA:${issuerA.publicKey()}`, B: `ATRB:${issuerB.publicKey()}`, sacA, sacB },
    tx,
    screens: {
      horizon: { A: hA, B: hB },
      prediction: {
        A: { status: bA.result.status, reasons: bA.result.reasons.map((r) => r.code), ledger: bA.pin.ledger, digest: bA.digest.value, bundle: 'demo-bundle-A.json', verifyOffline: vA.ok },
        B: { status: bB.result.status, reasons: bB.result.reasons.map((r) => r.code), ledger: bB.pin.ledger, digest: bB.digest.value, bundle: 'demo-bundle-B.json', verifyOffline: vB.ok },
      },
      mintA: { ok: mintA.ok, verdict: attemptVerdict(mintA), hash: mintA.hash, ...(mintA.ledger ? { ledger: mintA.ledger } : {}), balanceBefore: String(before), balanceAfter: String(after) },
      mintB: {
        deploySacB: { by: 'dave', hash: depB.hash, ...(depB.ledger ? { ledger: depB.ledger } : {}) },
        sacBAdmin: adminB.admin,
        issuerB: issuerB.publicKey(),
        attempts: [
          { by: 'dave', ok: tryDave.ok, verdict: vDave, hash: tryDave.hash, ...(tryDave.ledger ? { ledger: tryDave.ledger } : {}), ...(tryDave.detail ? { detail: tryDave.detail } : {}) },
          { by: 'issuerB master key (weight 0)', ok: tryIssuer.ok, verdict: vIssuer, hash: tryIssuer.hash, ...(tryIssuer.ledger ? { ledger: tryIssuer.ledger } : {}), ...(tryIssuer.detail ? { detail: tryIssuer.detail } : {}) },
        ],
        balanceBefore: String(beforeB),
        balanceAfter: String(afterB),
      },
      matched: { A: matchA, B: matchB },
    },
    passed,
  };
  if (o.keep) writeFileSync(join(o.outDir, 'demo-run.json'), JSON.stringify(run, null, 2) + '\n');
  return run;
}
