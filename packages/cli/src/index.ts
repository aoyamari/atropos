#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { BUNDLE_SCHEMA, jcs, verifyBundleText, type Bundle, type Classification } from '@atropos/core';
import { collectBundle, NETWORKS, networkByName, VERSION } from '@atropos/fetch';
import { runBench, runCeremony, runDemo, runScan } from '@atropos/lab';

const EXIT_ERROR = 1;

const HELP = `atropos ${VERSION} - Don't trust a locked issuer. Verify every mint path is cut.

Usage:
  atropos check <CODE:ISSUER | C...> [--network mainnet|testnet] [--json] [--out bundle.json]
                [--lock-tx HASH] [--deploy-tx HASH]
  atropos ceremony [--network testnet|local] [--code ATRC] [--supply 1000000] [--deploy-sac-after-lock] [--out-dir DIR]
  atropos scan [--network mainnet|testnet] [--out-dir docs] [--list FILE]
  atropos verify <bundle.json> [--online] [--json]
  atropos demo [--network testnet|local] [--keep] [--out-dir DIR]
  atropos bench testnet [--concurrency N] [--out-dir DIR] [--only C01,C04]

Exit codes (check): 0 = CAPPED, 10 = MINTABLE, 20 = UNKNOWN, 1 = error
Exit codes (verify): 0 = bundle verifies (and, with --online, live verdict unchanged), 2 = mismatch, 1 = error
check/verify network access is read-only (getLedgerEntries, simulateTransaction, Horizon GET).
--lock-tx/--deploy-tx record those transactions (RPC getTransaction) so a SAC deployed after the issuer lock is CAPPED.
ceremony issues a fixed supply, locks the issuer before any SAC exists, and writes CAPPED bundles + ceremony-run.json.
demo/bench/ceremony WRITE to testnet (or a local quickstart) with ephemeral in-memory keys: 1 Friendbot call, nothing on disk.
  demo writes demo-bundle-A.json + demo-bundle-B.json to --out-dir (default .);
  --keep also writes demo-run.json (public keys, tx hashes, timings) and demo-transcript.txt.
  --network local uses stellar/quickstart at http://localhost:8000 (override: ATROPOS_LOCAL_URL).`;

interface Args {
  cmd?: string;
  pos: string[];
  network: 'mainnet' | 'testnet' | 'local';
  networkGiven: boolean;
  json: boolean;
  out?: string;
  outDir?: string;
  online: boolean;
  keep: boolean;
  concurrency: number;
  only?: string[];
  lockTx?: string;
  deployTx?: string;
  code: string;
  supply: bigint;
  deploySacAfterLock: boolean;
  list?: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { pos: [], network: 'mainnet', networkGiven: false, json: false, online: false, keep: false, concurrency: 4, code: 'ATRC', supply: 1_000_000n, deploySacAfterLock: false };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === '--network' || t === '-n') {
      const v = argv[++i];
      if (v !== 'mainnet' && v !== 'testnet' && v !== 'local') throw new Error('--network must be mainnet, testnet or local');
      a.network = v;
      a.networkGiven = true;
    } else if (t === '--json') a.json = true;
    else if (t === '--online') a.online = true;
    else if (t === '--keep') a.keep = true;
    else if (t === '--out-dir') {
      const v = argv[++i];
      if (!v) throw new Error('--out-dir needs a path');
      a.outDir = v;
    } else if (t === '--lock-tx') a.lockTx = argv[++i];
    else if (t === '--deploy-tx') a.deployTx = argv[++i];
    else if (t === '--code') a.code = argv[++i] ?? '';
    else if (t === '--supply') {
      const v = argv[++i] ?? '';
      if (!/^[1-9][0-9]{0,11}$/.test(v)) throw new Error('--supply must be a positive integer (whole units)');
      a.supply = BigInt(v);
    } else if (t === '--deploy-sac-after-lock') a.deploySacAfterLock = true;
    else if (t === '--list') a.list = argv[++i];
    else if (t === '--only') a.only = (argv[++i] ?? '').split(',').filter(Boolean);
    else if (t === '--concurrency') a.concurrency = Math.max(1, Number(argv[++i] ?? 4));
    else if (t === '--out' || t === '-o') {
      const v = argv[++i];
      if (!v) throw new Error('--out needs a path');
      a.out = v;
    } else if (t === '-h' || t === '--help') a.cmd = 'help';
    else if (t.startsWith('-')) throw new Error(`unknown flag ${t}`);
    else if (!a.cmd) a.cmd = t;
    else a.pos.push(t);
  }
  return a;
}

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const statusColor = (s: string) => (s === 'CAPPED' ? c('32;1', s) : s === 'MINTABLE' ? c('31;1', s) : c('33;1', s));
const stateColor = (s: string) => (s === 'closed' ? c('32', s) : s === 'open' ? c('31', s) : s === 'unknown' ? c('33', s) : c('2', s));

function renderResult(b: Bundle, r: Classification): string {
  const lines: string[] = [];
  lines.push(`atropos check ${b.target.input}  [${b.network.name}, pinned ledger ${b.pin.ledger}]`);
  if (b.target.kind === 'asset') lines.push(`  SAC ${b.target.contractId}`);
  lines.push(`STATUS  ${statusColor(r.status)}  (exit ${r.exitCode})`);
  if (r.reasons.length) {
    lines.push('reasons:');
    for (const x of r.reasons) lines.push(`  - ${x.code} [${x.path}] ${x.detail}`);
  }
  if (r.status === 'UNKNOWN' && r.reasons.some((x) => x.code === 'DELEGATED_CONTRACT')) {
    lines.push(c('2', '  note: delegated issuance by design - supply is governed by contract code, which Atropos does not audit. Not a vulnerability finding.'));
  }
  lines.push('mint paths:');
  for (const p of r.paths) lines.push(`  ${p.id} ${stateColor(p.state.padEnd(7))} ${p.title}\n       ${c('2', p.detail)}`);
  lines.push(`evidence: ${b.evidence.entries.length} ledger entries (${b.pin.rpcs.map((x) => x.url.replace('https://', '')).join(', ')})`);
  lines.push(`digest  sha256:${b.digest.value}  (RFC 8785 JCS)`);
  return lines.join('\n');
}

async function cmdCheck(a: Args): Promise<number> {
  const input = a.pos[0];
  if (!input) throw new Error('check needs a target: CODE:ISSUER or C...');
  const log = (m: string) => process.stderr.write(c('2', `[atropos] ${m}\n`));
  const ceremonyTxs = [...(a.lockTx ? [{ role: 'issuer_lock' as const, hash: a.lockTx }] : []), ...(a.deployTx ? [{ role: 'sac_deploy' as const, hash: a.deployTx }] : [])];
  const bundle = await collectBundle(input, NETWORKS[a.network], { log, ...(ceremonyTxs.length ? { ceremonyTxs } : {}) });
  if (a.out) writeFileSync(a.out, JSON.stringify(bundle, null, 2) + '\n');
  if (a.json) process.stdout.write(JSON.stringify(bundle, null, 2) + '\n');
  else {
    process.stdout.write(renderResult(bundle, bundle.result) + '\n');
    if (a.out) process.stdout.write(`bundle written to ${a.out}\n`);
  }
  return bundle.result.exitCode;
}

async function cmdVerify(a: Args): Promise<number> {
  const path = a.pos[0];
  if (!path) throw new Error('verify needs a bundle path');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new Error(`${path}: not readable (${(e as Error).message})`, { cause: e });
  }
  // Duplicate property names and invalid JSON are rejected BEFORE JSON.parse; verification never throws.
  const v = verifyBundleText(text);
  const b = (v.value ?? {}) as Bundle;
  const report: Record<string, unknown> = {
    offline: { ok: v.ok, schemaOk: v.schemaOk, schemaErrors: v.schemaErrors, digestOk: v.digestOk, resultOk: v.resultOk, integrityErrors: v.integrityErrors, recordedStatus: (b as Partial<Bundle>)?.result?.status ?? null, recomputedStatus: v.recomputed?.status ?? null, digest: v.recomputedDigest },
  };
  let ok = v.ok;
  if (a.online && !v.schemaOk) throw new Error(`${path} is not a valid ${BUNDLE_SCHEMA} bundle: ${v.schemaErrors.join('; ')}`);
  if (a.online) {
    const net = networkByName(b.network.name);
    if (net.passphrase !== b.network.passphrase) throw new Error('bundle network passphrase does not match a known network');
    // Re-fetch the same ceremony transactions (by hash) so the live verdict is judged on the same kind of evidence.
    const ceremonyTxs = (b.evidence.ceremonyTxs ?? []).map((t) => ({ role: t.role, hash: t.hash }));
    const live = await collectBundle(b.target.input, net, { log: (m) => process.stderr.write(`[atropos] ${m}\n`), ...(ceremonyTxs.length ? { ceremonyTxs } : {}) });
    const recorded = new Map(b.evidence.entries.map((e) => [e.key, e]));
    const changed: { role: string; change: string }[] = [];
    for (const e of live.evidence.entries) {
      const old = recorded.get(e.key);
      if (!old) changed.push({ role: e.role, change: 'new entry (not in bundle)' });
      else if (old.xdr !== e.xdr) changed.push({ role: e.role, change: old.xdr === null ? 'created' : e.xdr === null ? 'deleted' : `modified (lastModified ${old.lastModifiedLedgerSeq} -> ${e.lastModifiedLedgerSeq})` });
      else if ((old.liveUntilLedgerSeq ?? 0) !== (e.liveUntilLedgerSeq ?? 0)) changed.push({ role: e.role, change: `TTL ${old.liveUntilLedgerSeq} -> ${e.liveUntilLedgerSeq}` });
    }
    for (const e of b.evidence.entries) if (!live.evidence.entries.some((x) => x.key === e.key)) changed.push({ role: e.role, change: 'no longer queried (dependency changed)' });
    // Verdict = status + reason codes (path details legitimately mention ledger numbers that move).
    const verdictOf = (r: Classification) => jcs({ status: r.status, reasons: [...new Set(r.reasons.map((x) => `${x.path}:${x.code}`))].sort() });
    const sameVerdict = verdictOf(live.result) === verdictOf(b.result);
    report.online = { pinnedLedger: b.pin.ledger, liveLedger: live.pin.ledger, recordedStatus: b.result.status, liveStatus: live.result.status, sameVerdict, changedEntries: changed };
    ok = ok && sameVerdict;
  }
  if (a.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    const off = report.offline as Record<string, unknown>;
    process.stdout.write(`verify ${path}\n`);
    process.stdout.write(`  offline: ${off.ok ? c('32;1', 'PASS') : c('31;1', 'FAIL')}  schema=${off.schemaOk} digest=${off.digestOk} verdict=${off.resultOk} (recorded ${off.recordedStatus}, recomputed ${off.recomputedStatus})\n`);
    if (v.schemaErrors.length) process.stdout.write(`  schema errors:\n${v.schemaErrors.map((x) => `    - ${x}`).join('\n')}\n`);
    if (v.integrityErrors.length) process.stdout.write(`  integrity errors:\n${v.integrityErrors.map((x) => `    - ${x}`).join('\n')}\n`);
    if (v.recomputedDigest) process.stdout.write(`  digest sha256:${v.recomputedDigest}\n`);
    if (report.online) {
      const on = report.online as { pinnedLedger: number; liveLedger: number; recordedStatus: string; liveStatus: string; sameVerdict: boolean; changedEntries: { role: string; change: string }[] };
      process.stdout.write(`  online:  ${on.sameVerdict ? c('32;1', 'SAME VERDICT') : c('31;1', 'VERDICT CHANGED')}  ledger ${on.pinnedLedger} -> ${on.liveLedger}  ${on.recordedStatus} -> ${on.liveStatus}\n`);
      for (const ch of on.changedEntries) process.stdout.write(`    ~ ${ch.role}: ${ch.change}\n`);
      if (!on.changedEntries.length) process.stdout.write('    no ledger entry changed\n');
    }
  }
  return ok ? 0 : 2;
}

// eslint-disable-next-line no-control-regex -- strip ANSI color codes from the saved transcript
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

async function cmdDemo(a: Args): Promise<number> {
  const network = a.networkGiven ? a.network : 'testnet';
  if (network === 'mainnet') throw new Error('demo writes transactions: use --network testnet or local');
  const outDir = a.outDir ?? '.';
  const transcript: string[] = [];
  const run = await runDemo({
    network,
    outDir,
    keep: a.keep,
    color: !!color,
    print: (s) => {
      process.stdout.write(s + '\n');
      transcript.push(stripAnsi(s));
    },
    log: (s) => process.stderr.write(c('2', `[atropos] ${s}\n`)),
  });
  if (a.keep) writeFileSync(`${outDir}/demo-transcript.txt`, transcript.join('\n') + '\n');
  return run.passed ? 0 : 2;
}

async function cmdCeremony(a: Args): Promise<number> {
  const network = a.networkGiven ? a.network : 'testnet';
  if (network === 'mainnet') throw new Error('ceremony writes transactions: use --network testnet or local');
  const transcript: string[] = [];
  const outDir = a.outDir ?? '.';
  const run = await runCeremony({
    network,
    outDir,
    code: a.code,
    supply: a.supply,
    deploySacAfterLock: a.deploySacAfterLock,
    color: !!color,
    print: (s) => {
      process.stdout.write(s + '\n');
      transcript.push(stripAnsi(s));
    },
    log: (s) => process.stderr.write(c('2', `[atropos] ${s}\n`)),
  });
  writeFileSync(`${outDir}/ceremony-transcript.txt`, transcript.join('\n') + '\n');
  return run.passed ? 0 : 2;
}

async function cmdScan(a: Args): Promise<number> {
  if (a.network === 'local') throw new Error('scan: use --network mainnet or testnet');
  const outDir = a.outDir ?? 'docs';
  const listPath = a.list ?? `scan/${a.network}.json`;
  process.stdout.write(`atropos scan ${a.network}: ${listPath} -> ${outDir}/${a.network}-scan.{json,md}\n`);
  const r = await runScan({ network: a.network, listPath, outDir, print: (s) => process.stdout.write(s + '\n'), log: (s) => process.stderr.write(c('2', `[scan] ${s}\n`)) });
  const s = r.summary;
  process.stdout.write(`${s.assets} assets: ${s.CAPPED} CAPPED, ${s.MINTABLE} MINTABLE, ${s.UNKNOWN} UNKNOWN, ${s.errors} errors; RPCs agreed: ${s.allRpcsAgreed}; bundles verify: ${s.allBundlesVerify}\n`);
  return s.errors === 0 && s.allBundlesVerify && s.allRpcsAgreed ? 0 : 2;
}

async function cmdBench(a: Args): Promise<number> {
  if (a.pos[0] !== 'testnet') throw new Error('usage: atropos bench testnet');
  const outDir = a.outDir ?? 'bench/testnet';
  const { summary, meta, gate } = await runBench({ outDir, concurrency: a.concurrency, ...(a.only ? { only: a.only } : {}), log: (s) => process.stderr.write(c('2', `[bench] ${s}\n`)) });
  process.stdout.write(`\nbench testnet: ${meta.cases} cases, ${Number(meta.seconds).toFixed(0)} s, errors ${meta.errors}, inconclusive truth ${meta.inconclusive}\n`);
  process.stdout.write(`${'checker'.padEnd(20)} correct  FALSE-GREEN  false-red  yellow(minted)  yellow(not)  inconcl.  definitive\n`);
  for (const s of summary) process.stdout.write(`${s.checker.padEnd(20)} ${String(s.correct).padStart(7)}  ${String(s.false_green).padStart(11)}  ${String(s.false_red).padStart(9)}  ${String(s.yellow_on_minted).padStart(14)}  ${String(s.yellow_on_not_minted).padStart(11)}  ${String(s.inconclusive).padStart(8)}  ${String(s.definitiveCoveragePct + '%').padStart(10)}\n`);
  process.stdout.write(`results: ${outDir}/results.md, ${outDir}/results.json\n`);
  if (!gate.pass) for (const f of gate.failures) process.stdout.write(c('31', `gate: ${f}\n`));
  process.stdout.write(`gate: ${gate.pass ? c('32', 'PASS') : c('31', 'FAIL')}\n`);
  return gate.pass ? 0 : 2;
}

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2));
  if (!a.cmd || a.cmd === 'help') {
    process.stdout.write(HELP + '\n');
    return a.cmd ? 0 : EXIT_ERROR;
  }
  if (a.cmd === 'check') return cmdCheck(a);
  if (a.cmd === 'verify') return cmdVerify(a);
  if (a.cmd === 'demo') return cmdDemo(a);
  if (a.cmd === 'bench') return cmdBench(a);
  if (a.cmd === 'ceremony') return cmdCeremony(a);
  if (a.cmd === 'scan') return cmdScan(a);
  if (a.cmd === 'version' || a.cmd === '--version') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  throw new Error(`unknown command ${a.cmd}`);
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`atropos: error: ${(e as Error)?.message ?? e}\n`);
    process.exit(EXIT_ERROR);
  },
);
