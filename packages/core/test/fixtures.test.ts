import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeDigest, sealBundle, verifyBundleOffline, type Bundle } from '../src/index.js';

const root = join(import.meta.dirname, '..', '..', '..', 'fixtures');
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as { fixtures: Record<string, { target: string; expectStatus: string; expectReasons: string[] }> };
const load = (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8')) as Bundle;

describe('real fixtures (offline re-derivation)', () => {
  for (const [name, exp] of Object.entries(manifest.fixtures)) {
    it(`${name}: ${exp.target} => ${exp.expectStatus}`, () => {
      const b = load(name);
      const v = verifyBundleOffline(b);
      expect(v.integrityErrors).toEqual([]);
      expect(v.schemaOk).toBe(true);
      expect(v.digestOk).toBe(true);
      expect(v.resultOk).toBe(true);
      expect(v.recomputed.status).toBe(exp.expectStatus);
      expect([...new Set(v.recomputed.reasons.map((r) => r.code))].sort()).toEqual(exp.expectReasons);
    });
  }

  it('day-1 acceptance: BLND and USDT0 are NOT CAPPED (delegated issuance)', () => {
    for (const n of ['mainnet/blnd.json', 'mainnet/usdt0.json']) {
      const r = verifyBundleOffline(load(n)).recomputed;
      expect(r.status).toBe('UNKNOWN');
      expect(r.reasons.map((x) => x.code)).toContain('DELEGATED_CONTRACT');
    }
  });
});

describe('tamper detection', () => {
  it('editing the recorded verdict breaks digest and verdict check', () => {
    const b = load('mainnet/blnd.json');
    b.result.status = 'CAPPED';
    const v = verifyBundleOffline(b);
    expect(v.digestOk).toBe(false);
    expect(v.resultOk).toBe(false);
    expect(v.ok).toBe(false);
  });
  it('re-sealing a forged verdict still fails: verdict is re-derived from XDR', () => {
    const b = load('mainnet/blnd.json');
    const { digest: _d, ...rest } = b;
    void _d;
    const forged = sealBundle({ ...rest, result: { ...rest.result, status: 'CAPPED', exitCode: 0, reasons: [] } });
    const v = verifyBundleOffline(forged);
    expect(v.digestOk).toBe(true);
    expect(v.resultOk).toBe(false);
    expect(v.ok).toBe(false);
  });
  it('swapping in another account entry under the issuer role is caught', () => {
    const b = load('mainnet/blnd.json');
    const capped = load('mainnet/zomb-capped.json');
    const i = b.evidence.entries.findIndex((e) => e.role === 'issuer_account');
    const other = capped.evidence.entries.find((e) => e.role === 'issuer_account')!;
    b.evidence.entries[i] = { ...b.evidence.entries[i]!, xdr: other.xdr };
    const v = verifyBundleOffline(b);
    expect(v.integrityErrors.join(' ')).toMatch(/does not match its ledger key/);
    expect(v.ok).toBe(false);
  });
  it('dropping the SAC admin contract evidence cannot produce CAPPED', () => {
    const b = load('mainnet/blnd.json');
    b.evidence.entries = b.evidence.entries.filter((e) => e.role !== 'admin_contract_instance');
    b.digest.value = computeDigest(b);
    const v = verifyBundleOffline(b);
    expect(v.recomputed.status).not.toBe('CAPPED');
  });
  it('removing the SAC instance entry of a CAPPED asset cannot keep it CAPPED', () => {
    const b = load('mainnet/zomb-capped.json');
    const i = b.evidence.entries.findIndex((e) => e.role === 'sac_instance');
    b.evidence.entries[i] = { ...b.evidence.entries[i]!, xdr: null, liveUntilLedgerSeq: null, lastModifiedLedgerSeq: null };
    const v = verifyBundleOffline(b);
    expect(v.recomputed.status).toBe('UNKNOWN'); // absent without deploy-simulation proof
  });
  it('hiding a listed sell offer entry makes the offer list incomplete (UNKNOWN), never CAPPED', () => {
    const b = load('testnet/locked-issuer-open-offer.json');
    b.evidence.entries = b.evidence.entries.filter((e) => e.role !== 'issuer_offer');
    const v = verifyBundleOffline(b);
    expect(v.recomputed.status).not.toBe('CAPPED');
  });
  it('wrong network passphrase is caught (SAC id no longer matches)', () => {
    const b = load('mainnet/zomb-capped.json');
    b.network.passphrase = 'Test SDF Network ; September 2015';
    expect(verifyBundleOffline(b).integrityErrors.join(' ')).toMatch(/SAC id/);
  });
});

describe('recorded testnet runs (golden demo + benchmark) re-verify offline', () => {
  const repo = join(root, '..');
  const run = JSON.parse(readFileSync(join(repo, 'docs/golden-run/demo-run.json'), 'utf8')) as { screens: { check: Record<'A' | 'B', { status: string; digest: string }> } };
  for (const n of ['A', 'B'] as const) {
    it(`golden demo bundle ${n} => ${run.screens.check[n].status}`, () => {
      const b = JSON.parse(readFileSync(join(repo, `docs/golden-run/demo-bundle-${n}.json`), 'utf8')) as Bundle;
      const v = verifyBundleOffline(b);
      expect(v.ok).toBe(true);
      expect(v.recomputed.status).toBe(run.screens.check[n].status);
      expect(v.recomputedDigest).toBe(run.screens.check[n].digest);
    });
  }
  const bench = JSON.parse(readFileSync(join(repo, 'bench/testnet/results.json'), 'utf8')) as { results: { id: string; atropos: { status: string; bundle: string; digest: string } }[] };
  for (const r of bench.results) {
    it(`bench ${r.id} bundle => ${r.atropos.status}`, () => {
      const b = JSON.parse(readFileSync(join(repo, 'bench/testnet', r.atropos.bundle), 'utf8')) as Bundle;
      const v = verifyBundleOffline(b);
      expect(v.ok).toBe(true);
      expect(v.recomputed.status).toBe(r.atropos.status);
      expect(v.recomputedDigest).toBe(r.atropos.digest);
    });
  }
});
