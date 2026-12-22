import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { verifyBundleOffline, type Bundle, type PathId } from '@atropos/core';
import { collectBundle, horizonOnlyView, networkByName, parseTarget, VERSION, type HorizonOnlyView } from '@atropos/fetch';

/**
 * `atropos scan`: check a fixed list of assets, write one bundle per asset plus a JSON + Markdown report.
 * Reproducible: every verdict is re-derivable offline from its bundle (`atropos verify`), and the list, generator
 * version, RPCs and pin ledgers are recorded. A re-run later gives new pins (and new digests) but must give the same
 * verdict unless the ledger changed; `verify --online` shows which entry changed.
 */
export interface ScanItem {
  label: string;
  target: string;
  note?: string;
  lockTx?: string;
  deployTx?: string;
}

export interface ScanRow {
  label: string;
  target: string;
  note?: string;
  ceremonyTxs: string[];
  status: string;
  reasons: string[];
  paths: Record<string, string>;
  delegatedByDesign: boolean;
  horizonOnly: { b0: string; b1: string; b2: string; masterWeight: number | null; otherSigners: number } | null;
  differsFromHorizonOnly: boolean; // Atropos differs from Horizon-only: a Horizon-only checker says "looks capped" while Atropos does not say CAPPED (no mint ground truth on mainnet)
  pinLedger: number;
  rpcs: string[];
  rpcAgreement: string; // e.g. "2/2": RPCs that returned byte-identical entries for every key
  bundle: string;
  digest: string;
  verifyOffline: boolean;
  error?: string;
}

export interface ScanReport {
  schema: 'atropos.scan/v1';
  generator: { name: 'atropos'; version: string };
  network: string;
  command: string;
  list: string;
  outDir: string;
  startedAt: string;
  finishedAt: string;
  rpcs: string[];
  horizon: string;
  summary: { assets: number; CAPPED: number; MINTABLE: number; UNKNOWN: number; errors: number; allRpcsAgreed: boolean; allBundlesVerify: boolean; differsFromHorizonOnly: number };
  rows: ScanRow[];
}

export interface ScanOptions {
  network: 'mainnet' | 'testnet';
  listPath: string;
  outDir: string; // report files go here; bundles under <outDir>/scan-bundles/<network>/
  log: (s: string) => void;
  print: (s: string) => void;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const PATHS: PathId[] = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9'];

export async function runScan(o: ScanOptions): Promise<ScanReport> {
  const net = networkByName(o.network);
  if (o.network === 'mainnet' && net.rpcs.length < 2) throw new Error('mainnet scan needs at least 2 independent RPCs');
  const list = JSON.parse(readFileSync(o.listPath, 'utf8')) as { assets: ScanItem[] };
  const bundleDir = join(o.outDir, 'scan-bundles', o.network);
  mkdirSync(bundleDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const rows: ScanRow[] = [];
  for (const item of list.assets) {
    const file = join(bundleDir, `${slug(item.label)}.json`);
    const ceremonyTxs = [...(item.lockTx ? [{ role: 'issuer_lock' as const, hash: item.lockTx }] : []), ...(item.deployTx ? [{ role: 'sac_deploy' as const, hash: item.deployTx }] : [])];
    try {
      let b: Bundle | undefined;
      let agree = 0;
      // Every key must come back byte-identical from EVERY configured RPC; retry the asset if one RPC dropped out.
      for (let attempt = 0; attempt < 3; attempt++) {
        b = await collectBundle(item.target, net, { log: o.log, ...(ceremonyTxs.length ? { ceremonyTxs } : {}) });
        agree = Math.min(...b.evidence.entries.map((e) => e.sources.length));
        if (agree >= net.rpcs.length) break;
        o.log(`${item.label}: only ${agree}/${net.rpcs.length} RPCs answered; retrying`);
      }
      const bundle = b!;
      writeFileSync(file, JSON.stringify(bundle, null, 2) + '\n');
      const v = verifyBundleOffline(JSON.parse(readFileSync(file, 'utf8')));
      const parsed = parseTarget(item.target);
      let hz: HorizonOnlyView | null = null;
      const asset = parsed.kind === 'asset' ? parsed : bundle.target.kind === 'asset' ? { code: bundle.target.code, issuer: bundle.target.issuer } : null;
      if (asset) hz = await horizonOnlyView(net, asset, { log: o.log });
      const reasons = [...new Set(bundle.result.reasons.map((r) => r.code))];
      const paths = Object.fromEntries(PATHS.map((id) => [id, bundle.result.paths.find((p) => p.id === id)?.state ?? '-']));
      const row: ScanRow = {
        label: item.label,
        target: item.target,
        ...(item.note ? { note: item.note } : {}),
        ceremonyTxs: (bundle.evidence.ceremonyTxs ?? []).map((t) => `${t.role}:${t.hash}`),
        status: bundle.result.status,
        reasons,
        paths,
        delegatedByDesign: reasons.includes('DELEGATED_CONTRACT'),
        horizonOnly: hz ? { b0: hz.b0.verdict, b1: hz.b1.verdict, b2: hz.b2.verdict, masterWeight: hz.account.masterWeight, otherSigners: hz.account.otherSigners } : null,
        differsFromHorizonOnly: !!hz && bundle.result.status !== 'CAPPED' && (hz.b0.verdict === 'green' || hz.b1.verdict === 'green' || hz.b2.verdict === 'green'),
        pinLedger: bundle.pin.ledger,
        rpcs: bundle.pin.rpcs.map((r) => r.url),
        rpcAgreement: `${agree}/${net.rpcs.length}`,
        bundle: relative(o.outDir, file),
        digest: bundle.digest.value,
        verifyOffline: v.ok,
      };
      rows.push(row);
      o.print(`  ${item.label.padEnd(34)} ${row.status.padEnd(8)} ${reasons.join(', ') || '-'}  (RPCs ${row.rpcAgreement}, verify ${v.ok ? 'PASS' : 'FAIL'})`);
    } catch (e) {
      rows.push({ label: item.label, target: item.target, ...(item.note ? { note: item.note } : {}), ceremonyTxs: ceremonyTxs.map((t) => `${t.role}:${t.hash}`), status: 'ERROR', reasons: [], paths: {}, delegatedByDesign: false, horizonOnly: null, differsFromHorizonOnly: false, pinLedger: 0, rpcs: [], rpcAgreement: '0/0', bundle: '', digest: '', verifyOffline: false, error: (e as Error).message });
      o.print(`  ${item.label.padEnd(34)} ERROR ${(e as Error).message}`);
    }
  }
  const ok = rows.filter((r) => r.status !== 'ERROR');
  const report: ScanReport = {
    schema: 'atropos.scan/v1',
    generator: { name: 'atropos', version: VERSION },
    network: o.network,
    command: `atropos scan --network ${o.network} --list ${o.listPath} --out-dir ${o.outDir}`,
    list: o.listPath,
    outDir: o.outDir,
    startedAt,
    finishedAt: new Date().toISOString(),
    rpcs: net.rpcs,
    horizon: net.horizon,
    summary: {
      assets: rows.length,
      CAPPED: ok.filter((r) => r.status === 'CAPPED').length,
      MINTABLE: ok.filter((r) => r.status === 'MINTABLE').length,
      UNKNOWN: ok.filter((r) => r.status === 'UNKNOWN').length,
      errors: rows.length - ok.length,
      allRpcsAgreed: ok.every((r) => r.rpcAgreement === `${net.rpcs.length}/${net.rpcs.length}`),
      allBundlesVerify: ok.every((r) => r.verifyOffline),
      differsFromHorizonOnly: ok.filter((r) => r.differsFromHorizonOnly).length,
    },
    rows,
  };
  writeFileSync(join(o.outDir, `${o.network}-scan.json`), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(o.outDir, `${o.network}-scan.md`), renderScanMarkdown(report));
  return report;
}

const short = (t: string) => t.replace(/^([^:]+):(G.{4}).*(.{4})$/, '$1:$2…$3');

export function renderScanMarkdown(r: ScanReport): string {
  const L: string[] = [];
  const s = r.summary;
  L.push(`# atropos scan: ${r.network}`, '');
  L.push(`Generated by \`${r.command}\` (atropos ${r.generator.version}), ${r.startedAt} → ${r.finishedAt}.`);
  L.push(`RPCs: ${r.rpcs.map((u) => `\`${u}\``).join(', ')}${r.network === 'mainnet' ? ' (every ledger entry must be byte-identical across all of them)' : ''}. Horizon: \`${r.horizon}\`.`, '');
  const pins = r.rows.filter((x) => x.status !== 'ERROR').map((x) => x.pinLedger);
  const range = pins.length ? ` Bundle pins: ${Math.min(...pins)}–${Math.max(...pins)}.` : '';
  L.push(`Scope: only the targets in [\`${r.list}\`](${relative(r.outDir, r.list)}), not a network-wide estimate.${range} See the [machine-readable report](${r.network}-scan.json).`, '');
  if (r.network === 'mainnet') {
    L.push(`Separate [Day-1 SAC probe](${relative(r.outDir, 'docs/day1-tests.md')}) (recorded 2026-12-20 UTC, commit \`38f7e25\`): the first 2,000 Horizon assets per network in ascending order. [Mainnet](${relative(r.outDir, 'evidence/uji-a-mainnet.json')}): 3 live, 36 archived, 1,961 absent. These are SAC instance states, not lock counts or supply verdicts.`, '');
  }
  L.push(`**${s.assets} assets: ${s.CAPPED} CAPPED, ${s.MINTABLE} MINTABLE, ${s.UNKNOWN} UNKNOWN${s.errors ? `, ${s.errors} errors` : ''}.** All RPCs agreed: ${s.allRpcsAgreed ? 'yes' : 'NO'}. All bundles verify offline: ${s.allBundlesVerify ? 'yes' : 'NO'}. Atropos differs from Horizon-only on ${s.differsFromHorizonOnly} asset(s): a Horizon-only checker says "looks capped", Atropos does not say CAPPED (no mint was attempted on mainnet, so this is a difference, not a measured false green).`, '');
  L.push('| asset | status | reasons | P1 P2 P3 P4 P5 P6 P7 P8 P9 | Horizon-only B0/B1/B2 | pin ledger | RPCs | bundle |');
  L.push('|---|---|---|---|---|---|---|---|');
  const sym = (st: string) => ({ closed: '✓', open: '✗', unknown: '?', 'n/a': '·' })[st] ?? '-';
  for (const x of r.rows) {
    if (x.status === 'ERROR') {
      L.push(`| ${x.label} \`${short(x.target)}\` | ERROR | ${x.error} | | | | | |`);
      continue;
    }
    const hz = x.horizonOnly ? `${x.horizonOnly.b0}/${x.horizonOnly.b1}/${x.horizonOnly.b2}${x.differsFromHorizonOnly ? ' ⚠' : ''}` : '-';
    const tag = x.ceremonyTxs.length ? ' (+ceremony tx)' : '';
    L.push(`| ${x.label}${tag}<br>\`${short(x.target)}\` | **${x.status}** | ${x.reasons.join(', ') || '-'} | ${Object.values(x.paths).map(sym).join(' ')} | ${hz} | ${x.pinLedger} | ${x.rpcAgreement} | [json](${x.bundle}) \`${x.digest.slice(0, 12)}…\` |`);
  }
  L.push('', 'Legend: ✓ closed, ✗ open, ? unknown, · n/a. ⚠ = differs from Horizon-only: a Horizon-only checker says "looks capped" but Atropos does not say CAPPED.', '');
  const del = r.rows.filter((x) => x.delegatedByDesign);
  if (del.length) {
    L.push(`**Delegated issuance by design (${del.map((x) => x.label).join(', ')}).** The SAC admin is a contract, so supply is governed by contract code. This is programmable issuance by design, not a bug or a vulnerability finding: Atropos does not audit WASM: P8 stays unknown (\`DELEGATED_CONTRACT\`), so such an asset is never CAPPED (it is MINTABLE when another path is open, e.g. an active issuer, otherwise UNKNOWN).`, '');
  }
  if (r.rows.some((x) => x.reasons.includes('UNVERIFIABLE_SAC_ALLOWANCES'))) {
    L.push('**UNVERIFIABLE_SAC_ALLOWANCES.** SAC allowances live in temporary storage and cannot be enumerated; public RPC event retention (~7 days) is shorter than maxEntryTTL (~180 days). An issuer that could sign recently, or a SAC deployed while the issuer could sign, cannot be proven allowance-free. A ceremony (lock before the SAC exists, record both tx) closes it.', '');
  }
  if (r.rows.some((x) => x.reasons.includes('MERGED_ISSUER'))) {
    L.push('**MERGED_ISSUER.** The issuer account does not exist. Horizon-only checkers usually treat that as "burned"; it is not: whoever holds the issuer key can re-create the account (master weight 1) and mint.', '');
  }
  L.push('Note on the P9 time bound: it uses the issuer entry\'s `lastModifiedLedgerSeq`, which any change to the account bumps (even an incoming XLM payment). That can only move a verdict from CAPPED towards UNKNOWN (fail closed), never to a false CAPPED.', '');
  for (const x of r.rows.filter((y) => y.note)) L.push(`- ${x.label}: ${x.note}`);
  const first = r.rows.find((x) => x.bundle)?.bundle;
  const fromRoot = first ? `${r.outDir.replace(/\/$/, '')}/${first}` : '<bundle>';
  L.push('', '## Reproduce', '', 'From the repository root (`atropos` = `node packages/cli/dist/index.js`):', '', '```sh', `atropos verify ${fromRoot}            # offline: schema, JCS SHA-256 digest, re-derived verdict`, `atropos verify ${fromRoot} --online   # re-fetch the same keys now, report changed entries`, `${r.command}   # full re-run (new pins, same verdicts unless the ledger changed)`, '```', '');
  L.push(`Each bundle records ledger XDR, RPC metadata and a verdict (RFC 8785 JCS + SHA-256). Offline verification re-derives the verdict; it is not a cryptographic proof of ledger state. The pin is the maximum ledger across sequential evidence groups, not an atomic snapshot. Compare each entry's \`observedAtLedger\` with \`pin.ledger\`. See the [threat model](${relative(r.outDir, 'docs/threat-model.md')}).`, '');
  return L.join('\n');
}
