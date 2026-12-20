#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { BUNDLE_SCHEMA, jcs, verifyBundleOffline, type Bundle, type Classification } from '@atropos/core';
import { collectBundle, NETWORKS, VERSION } from '@atropos/fetch';

const EXIT_ERROR = 1;

const HELP = `atropos ${VERSION} - Don't trust a locked issuer. Verify every mint path is cut.

Usage:
  atropos check <CODE:ISSUER | C...> [--network mainnet|testnet] [--json] [--out bundle.json]
  atropos verify <bundle.json> [--online] [--json]

Exit codes (check): 0 = CAPPED, 10 = MINTABLE, 20 = UNKNOWN, 1 = error
Exit codes (verify): 0 = bundle verifies (and, with --online, live verdict unchanged), 2 = mismatch, 1 = error
All network access is read-only (getLedgerEntries, simulateTransaction, Horizon GET).`;

interface Args {
  cmd?: string;
  pos: string[];
  network: 'mainnet' | 'testnet';
  json: boolean;
  out?: string;
  online: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { pos: [], network: 'mainnet', json: false, online: false };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === '--network' || t === '-n') {
      const v = argv[++i];
      if (v !== 'mainnet' && v !== 'testnet') throw new Error('--network must be mainnet or testnet');
      a.network = v;
    } else if (t === '--json') a.json = true;
    else if (t === '--online') a.online = true;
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
  const bundle = await collectBundle(input, NETWORKS[a.network], { log });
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
  const b = JSON.parse(readFileSync(path, 'utf8')) as Bundle;
  if (b?.schema !== BUNDLE_SCHEMA || !b.target || !b.evidence || !b.result) throw new Error(`${path} is not an ${BUNDLE_SCHEMA} file`);
  const v = verifyBundleOffline(b);
  const report: Record<string, unknown> = {
    offline: { ok: v.ok, schemaOk: v.schemaOk, digestOk: v.digestOk, resultOk: v.resultOk, integrityErrors: v.integrityErrors, recordedStatus: b.result?.status, recomputedStatus: v.recomputed.status, digest: v.recomputedDigest },
  };
  let ok = v.ok;
  if (a.online) {
    const net = b.network.name === 'testnet' ? NETWORKS.testnet : NETWORKS.mainnet;
    if (net.passphrase !== b.network.passphrase) throw new Error('bundle network passphrase does not match a known network');
    const live = await collectBundle(b.target.input, net, { log: (m) => process.stderr.write(`[atropos] ${m}\n`) });
    const recorded = new Map(b.evidence.entries.map((e) => [e.key, e]));
    const changed: { role: string; change: string }[] = [];
    for (const e of live.evidence.entries) {
      const old = recorded.get(e.key);
      if (!old) changed.push({ role: e.role, change: 'new entry (not in bundle)' });
      else if (old.xdr !== e.xdr) changed.push({ role: e.role, change: old.xdr === null ? 'created' : e.xdr === null ? 'deleted' : `modified (lastModified ${old.lastModifiedLedgerSeq} -> ${e.lastModifiedLedgerSeq})` });
      else if ((old.liveUntilLedgerSeq ?? 0) !== (e.liveUntilLedgerSeq ?? 0)) changed.push({ role: e.role, change: `TTL ${old.liveUntilLedgerSeq} -> ${e.liveUntilLedgerSeq}` });
    }
    for (const e of b.evidence.entries) if (!live.evidence.entries.some((x) => x.key === e.key)) changed.push({ role: e.role, change: 'no longer queried (dependency changed)' });
    const sameVerdict = jcs(live.result) === jcs(b.result);
    report.online = { pinnedLedger: b.pin.ledger, liveLedger: live.pin.ledger, recordedStatus: b.result.status, liveStatus: live.result.status, sameVerdict, changedEntries: changed };
    ok = ok && sameVerdict;
  }
  if (a.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    const off = report.offline as Record<string, unknown>;
    process.stdout.write(`verify ${path}\n`);
    process.stdout.write(`  offline: ${off.ok ? c('32;1', 'PASS') : c('31;1', 'FAIL')}  schema=${off.schemaOk} digest=${off.digestOk} verdict=${off.resultOk} (recorded ${off.recordedStatus}, recomputed ${off.recomputedStatus})\n`);
    if (v.integrityErrors.length) process.stdout.write(`  integrity errors:\n${v.integrityErrors.map((x) => `    - ${x}`).join('\n')}\n`);
    process.stdout.write(`  digest sha256:${v.recomputedDigest}\n`);
    if (report.online) {
      const on = report.online as { pinnedLedger: number; liveLedger: number; recordedStatus: string; liveStatus: string; sameVerdict: boolean; changedEntries: { role: string; change: string }[] };
      process.stdout.write(`  online:  ${on.sameVerdict ? c('32;1', 'SAME VERDICT') : c('31;1', 'VERDICT CHANGED')}  ledger ${on.pinnedLedger} -> ${on.liveLedger}  ${on.recordedStatus} -> ${on.liveStatus}\n`);
      for (const ch of on.changedEntries) process.stdout.write(`    ~ ${ch.role}: ${ch.change}\n`);
      if (!on.changedEntries.length) process.stdout.write('    no ledger entry changed\n');
    }
  }
  return ok ? 0 : 2;
}

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2));
  if (!a.cmd || a.cmd === 'help') {
    process.stdout.write(HELP + '\n');
    return a.cmd ? 0 : EXIT_ERROR;
  }
  if (a.cmd === 'check') return cmdCheck(a);
  if (a.cmd === 'verify') return cmdVerify(a);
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
