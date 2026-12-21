import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeDigest, deriveResult, jcs, sealBundle, validateBundle, verifyBundleOffline, type Bundle } from '../src/index.js';

const root = join(import.meta.dirname, '..', '..', '..', 'fixtures');
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as { fixtures: Record<string, { target: string; expectStatus: string; expectReasons: string[] }> };
const load = (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8')) as Bundle;
const reverify = (b: Bundle) => {
  b.digest.value = computeDigest(b);
  return verifyBundleOffline(b);
};
const status = (b: Bundle) => reverify(b).recomputed!.status;
const path = (b: Bundle, id: string) => reverify(b).recomputed!.paths.find((p) => p.id === id)!;

describe('real fixtures (offline re-derivation)', () => {
  for (const [name, exp] of Object.entries(manifest.fixtures)) {
    it(`${name}: ${exp.target} => ${exp.expectStatus}`, () => {
      const b = load(name);
      const v = verifyBundleOffline(b);
      expect(v.schemaErrors).toEqual([]);
      expect(v.integrityErrors).toEqual([]);
      expect(v.digestOk).toBe(true);
      expect(v.resultOk).toBe(true);
      expect(v.recomputed!.status).toBe(exp.expectStatus);
      expect([...new Set(v.recomputed!.reasons.map((r) => r.code))].sort()).toEqual(exp.expectReasons);
    });
  }

  it('day-1 acceptance: BLND and USDT0 are NOT CAPPED (delegated issuance)', () => {
    for (const n of ['mainnet/blnd.json', 'mainnet/usdt0.json']) {
      const r = verifyBundleOffline(load(n)).recomputed!;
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
    const v = reverify(b);
    expect(v.integrityErrors.join(' ')).toMatch(/does not match its ledger key/);
    expect(v.recomputed!.status).toBe('UNKNOWN');
    expect(v.ok).toBe(false);
  });
  it('dropping the SAC admin contract evidence cannot produce CAPPED', () => {
    const b = load('mainnet/blnd.json');
    b.evidence.entries = b.evidence.entries.filter((e) => e.role !== 'admin_contract_instance');
    expect(status(b)).not.toBe('CAPPED');
  });
  it('removing the SAC instance entry of a CAPPED asset cannot keep it CAPPED', () => {
    const b = load('mainnet/zomb-capped.json');
    const i = b.evidence.entries.findIndex((e) => e.role === 'sac_instance');
    b.evidence.entries[i] = { ...b.evidence.entries[i]!, xdr: null, liveUntilLedgerSeq: null, lastModifiedLedgerSeq: null };
    expect(status(b)).toBe('UNKNOWN'); // absent without deploy-simulation proof
  });
  it('hiding a listed sell offer entry makes the offer list incomplete (UNKNOWN), never CAPPED', () => {
    const b = load('testnet/locked-issuer-open-offer.json');
    b.evidence.entries = b.evidence.entries.filter((e) => e.role !== 'issuer_offer');
    expect(status(b)).not.toBe('CAPPED');
    expect(path(b, 'P6').state).toBe('unknown');
  });
  it('wrong network passphrase is caught offline (name/passphrase mismatch)', () => {
    const b = load('mainnet/zomb-capped.json');
    b.network.passphrase = 'Test SDF Network ; September 2015';
    const v = verifyBundleOffline(b);
    expect(v.ok).toBe(false);
    expect(v.schemaErrors.join(' ')).toMatch(/does not match its passphrase/);
  });
  it('duplicate ledger key / duplicated singleton role => integrity error, UNKNOWN', () => {
    const b = load('mainnet/zomb-capped.json');
    b.evidence.entries.push(structuredClone(b.evidence.entries.find((e) => e.role === 'issuer_account')!));
    const v = reverify(b);
    expect(v.integrityErrors.join(' ')).toMatch(/duplicate ledger key/);
    expect(v.integrityErrors.join(' ')).toMatch(/role issuer_account appears 2 times/);
    expect(v.recomputed!.status).toBe('UNKNOWN');
  });
  it('unknown evidence role => refused by schema validation before decoding', () => {
    const b = load('mainnet/zomb-capped.json');
    (b.evidence.entries[0] as { role: string }).role = 'trust_me';
    const v = verifyBundleOffline(b);
    expect(v.ok).toBe(false);
    expect(v.schemaErrors.join(' ')).toMatch(/entries\[0\] malformed/);
  });
  it('an approve event from another contract is rejected', () => {
    const b = load('testnet/locked-sac-admin-issuer.json');
    expect(b.evidence.allowanceScan).toBeTruthy();
    b.evidence.allowanceScan!.events.push({ ledger: b.pin.ledger - 1, contractId: 'CD25MNVTZDL4Y3XBCPCJXGXATV5WUHHOWMYFF4YBEGU5FCPGMYTVG5JY', topic: [], value: '' });
    expect(reverify(b).integrityErrors.join(' ')).toMatch(/approve event from another contract/);
  });
});

describe('runtime schema validation', () => {
  const good = () => load('mainnet/zomb-capped.json') as unknown as Record<string, unknown>;
  it('accepts a real bundle', () => expect(validateBundle(good())).toEqual([]));
  it('rejects non-objects and garbage without throwing', () => {
    for (const x of [null, 1, 'x', [], {}]) expect(verifyBundleOffline(x).ok).toBe(false);
    expect(verifyBundleOffline({ schema: 'atropos.bundle/v2' }).schemaOk).toBe(false);
  });
  it('digest.over must be bundle-without-digest', () => {
    const b = good();
    (b.digest as { over: string }).over = 'something-else';
    expect(validateBundle(b).join(' ')).toMatch(/digest/);
  });
  it('digest value must be 64 lowercase hex', () => {
    const b = good();
    (b.digest as { value: string }).value = 'ABC';
    expect(validateBundle(b).join(' ')).toMatch(/digest/);
  });
  it('v1 bundles are refused (re-record with v2)', () => {
    const b = good();
    b.schema = 'atropos.bundle/v1';
    expect(validateBundle(b).join(' ')).toMatch(/schema must be atropos\.bundle\/v2/);
  });
  it('unknown network name is refused', () => {
    const b = good();
    (b.network as { name: string }).name = 'devnet';
    expect(validateBundle(b).join(' ')).toMatch(/does not match its passphrase/);
  });
  it('malformed entries / missing result integrity are refused', () => {
    const b = good();
    ((b.evidence as { entries: unknown[] }).entries[0] as Record<string, unknown>).observedAtLedger = 'soon';
    expect(validateBundle(b).join(' ')).toMatch(/entries\[0\] malformed/);
    const c = good();
    delete (c.result as Record<string, unknown>).integrity;
    expect(validateBundle(c).join(' ')).toMatch(/result malformed/);
  });
  it('a lone surrogate anywhere makes the bundle non-canonicalizable', () => {
    const b = good();
    (b.notes as string[]).push('\ud800');
    expect(() => jcs(b)).toThrow();
    expect(verifyBundleOffline(b).ok).toBe(false);
  });
});

describe('P0.3 regression: TTL and observations judged against the PIN ledger (C03)', () => {
  // zomb-capped: live SAC, admin = locked issuer, CAPPED via the allowance time bound
  const sac = (b: Bundle) => b.evidence.entries.find((e) => e.role === 'sac_instance')!;
  it('liveUntil == pin => still live at the pin => CAPPED', () => {
    const b = load('mainnet/zomb-capped.json');
    sac(b).liveUntilLedgerSeq = b.pin.ledger;
    expect(status(b)).toBe('CAPPED');
  });
  it('liveUntil == pin - 1 => archived at the pin => UNKNOWN ARCHIVED_OR_UNVERIFIABLE_SAC', () => {
    const b = load('mainnet/zomb-capped.json');
    sac(b).liveUntilLedgerSeq = b.pin.ledger - 1;
    const r = reverify(b).recomputed!;
    expect(r.status).toBe('UNKNOWN');
    expect(r.reasons.map((x) => x.code)).toContain('ARCHIVED_OR_UNVERIFIABLE_SAC');
  });
  it('liveUntil >= observation but < pin (the old bug) => archived, never CAPPED', () => {
    const b = load('mainnet/zomb-capped.json');
    const e = sac(b);
    e.observedAtLedger = b.pin.ledger - 10;
    e.liveUntilLedgerSeq = b.pin.ledger - 5;
    expect(status(b)).toBe('UNKNOWN');
  });
  it('an observation after the pin => integrity error => UNKNOWN', () => {
    const b = load('mainnet/zomb-capped.json');
    sac(b).observedAtLedger = b.pin.ledger + 1;
    const v = reverify(b);
    expect(v.integrityErrors.join(' ')).toMatch(/observed at ledger .* > pin/);
    expect(v.recomputed!.status).toBe('UNKNOWN');
    expect(v.recomputed!.reasons[0]).toMatchObject({ code: 'EVIDENCE_INCOMPLETE', path: 'P0' });
  });
});

describe('P0.3 regression: never-deployed proof window (C18)', () => {
  // locked-no-sac: absent SAC proven by a createStellarAssetContract simulation
  const sacEntry = (b: Bundle) => b.evidence.entries.find((e) => e.role === 'sac_instance')!;
  it('baseline: simulation inside [observation, pin] => absent_proven => CAPPED', () => {
    const b = load('testnet/locked-no-sac.json');
    expect(b.evidence.sacDeploySimulation.length).toBeGreaterThan(0);
    for (const s of b.evidence.sacDeploySimulation) s.latestLedger = b.pin.ledger;
    expect(status(b)).toBe('CAPPED');
  });
  it('simulation after the pin => integrity error => UNKNOWN', () => {
    const b = load('testnet/locked-no-sac.json');
    b.evidence.sacDeploySimulation[0]!.latestLedger = b.pin.ledger + 1;
    const v = reverify(b);
    expect(v.integrityErrors.join(' ')).toMatch(/deploy simulation at ledger .* > pin/);
    expect(v.recomputed!.status).toBe('UNKNOWN');
  });
  it('simulation before the absent observation => not proven => UNKNOWN', () => {
    const b = load('testnet/locked-no-sac.json');
    b.evidence.sacDeploySimulation[0]!.latestLedger = sacEntry(b).observedAtLedger - 1;
    expect(status(b)).toBe('UNKNOWN');
  });
  it('a failed simulation => not proven => UNKNOWN', () => {
    const b = load('testnet/locked-no-sac.json');
    b.evidence.sacDeploySimulation[0]!.ok = false;
    b.evidence.sacDeploySimulation[0]!.error = 'HostError: Error(Storage, ExistingValue)';
    expect(status(b)).toBe('UNKNOWN');
  });
});

describe('P0.2 regression: Horizon offer listing must be complete AND fresh', () => {
  // locked-issuer-open-offer: 1 subentry (the offer), 0 signers => the numSubEntries shortcut does not apply
  const emptyListing = () => {
    const b = load('testnet/locked-issuer-open-offer.json');
    b.evidence.entries = b.evidence.entries.filter((e) => e.role !== 'issuer_offer');
    b.evidence.offers.listedIds = [];
    return b;
  };
  it('fresh, complete, consistent empty listing => P6 closed', () => expect(path(emptyListing(), 'P6').state).toBe('closed'));
  it('a listed offer with null XDR at the same ledger leaves P6 unknown', () => {
    const b = load('testnet/locked-issuer-open-offer.json');
    const offer = b.evidence.entries.find((e) => e.role === 'issuer_offer')!;
    expect(b.evidence.offers.listedIds).toHaveLength(1);
    expect(offer.observedAtLedger).toBe(b.evidence.offers.horizonLedger);
    expect(path(b, 'P6').state).toBe('open');
    offer.xdr = null;
    offer.lastModifiedLedgerSeq = null;
    expect(path(b, 'P6').state).toBe('unknown');
    expect(status(b)).not.toBe('CAPPED');
  });
  it('listing not complete (404 / no _embedded.records) => P6 unknown', () => {
    const b = emptyListing();
    b.evidence.offers.complete = false;
    expect(path(b, 'P6').state).toBe('unknown');
  });
  it('Horizon behind the RPC snapshot => P6 unknown', () => {
    const b = emptyListing();
    b.evidence.offers.horizonLedger = b.evidence.entries.find((e) => e.role === 'issuer_account')!.observedAtLedger - 1;
    expect(path(b, 'P6').state).toBe('unknown');
  });
  it('Horizon freshness unknown => P6 unknown', () => {
    const b = emptyListing();
    b.evidence.offers.horizonLedger = null;
    expect(path(b, 'P6').state).toBe('unknown');
  });
  it('Horizon account lastModified differs from the RPC entry => P6 unknown', () => {
    const b = emptyListing();
    b.evidence.offers.horizonAccount!.lastModifiedLedger -= 1;
    expect(path(b, 'P6').state).toBe('unknown');
  });
  it('Horizon subentry count differs from the RPC entry => P6 unknown', () => {
    const b = emptyListing();
    b.evidence.offers.horizonAccount!.subentryCount += 1;
    expect(path(b, 'P6').state).toBe('unknown');
  });
  it('shortcut kept: numSubEntries == signers.length proves no offers even without a listing', () => {
    const b = load('mainnet/zomb-capped.json');
    b.evidence.offers = { ...b.evidence.offers, complete: false, listedIds: [], horizonLedger: null, horizonAccount: null };
    expect(path(b, 'P6').state).toBe('closed');
    expect(status(b)).toBe('CAPPED');
  });
});

describe('recorded testnet runs (golden demo + benchmark) re-verify offline', () => {
  const repo = join(root, '..');
  const run = JSON.parse(readFileSync(join(repo, 'docs/golden-run/demo-run.json'), 'utf8')) as { screens: { prediction: Record<'A' | 'B', { status: string; digest: string }> } };
  for (const n of ['A', 'B'] as const) {
    it(`golden demo bundle ${n} => ${run.screens.prediction[n].status}`, () => {
      const b = JSON.parse(readFileSync(join(repo, `docs/golden-run/demo-bundle-${n}.json`), 'utf8')) as Bundle;
      const v = verifyBundleOffline(b);
      expect(v.ok).toBe(true);
      expect(v.recomputed!.status).toBe(run.screens.prediction[n].status);
      expect(v.recomputedDigest).toBe(run.screens.prediction[n].digest);
    });
  }
  for (const runDir of ['run-1', 'run-2']) {
    const cr = JSON.parse(readFileSync(join(repo, 'docs/ceremony', runDir, 'ceremony-run.json'), 'utf8')) as { passed: boolean; bundles: { file: string; status: string; digest: string }[] };
    for (const cb of cr.bundles) {
      it(`ceremony ${runDir} ${cb.file} => ${cb.status}`, () => {
        expect(cr.passed).toBe(true);
        const b = JSON.parse(readFileSync(join(repo, 'docs/ceremony', runDir, cb.file), 'utf8')) as Bundle;
        const v = verifyBundleOffline(b);
        expect(v.ok).toBe(true);
        expect(v.recomputed!.status).toBe('CAPPED');
        expect(v.recomputedDigest).toBe(cb.digest);
        if (b.evidence.ceremonyTxs?.some((t) => t.role === 'sac_deploy')) {
          // Without the ceremony transactions the same live-SAC evidence is UNKNOWN: the txs carry the P9 closure.
          const { ceremonyTxs: _c, ...rest } = b.evidence;
          void _c;
          expect(deriveResult({ ...b, evidence: rest }).result.status).toBe('UNKNOWN');
          // A ceremony tx tampered by one byte fails closed (P0).
          const t0 = b.evidence.ceremonyTxs[0]!;
          const bad = { ...b, evidence: { ...b.evidence, ceremonyTxs: [{ ...t0, hash: t0.hash.replace(/^./, (ch) => (ch === '0' ? '1' : '0')) }, ...b.evidence.ceremonyTxs.slice(1)] } };
          const r = deriveResult(bad);
          expect(r.result.status).toBe('UNKNOWN');
          expect(r.integrityErrors.join()).toMatch(/hash does not match/);
        }
      });
    }
  }
  for (const n of ['mainnet', 'testnet']) {
    const sr = JSON.parse(readFileSync(join(repo, `docs/${n}-scan.json`), 'utf8')) as { summary: { allRpcsAgreed: boolean }; rows: { label: string; status: string; bundle: string; digest: string; rpcAgreement: string }[] };
    it(`${n} scan: every RPC agreed`, () => expect(sr.summary.allRpcsAgreed).toBe(true));
    for (const r of sr.rows) {
      it(`${n} scan ${r.label} => ${r.status}`, () => {
        const b = JSON.parse(readFileSync(join(repo, 'docs', r.bundle), 'utf8')) as Bundle;
        const v = verifyBundleOffline(b);
        expect(v.ok).toBe(true);
        expect(v.recomputed!.status).toBe(r.status);
        expect(v.recomputedDigest).toBe(r.digest);
        if (n === 'mainnet') expect(new Set(b.evidence.entries.flatMap((e) => e.sources)).size).toBeGreaterThanOrEqual(2);
      });
    }
  }
  const bench = JSON.parse(readFileSync(join(repo, 'bench/testnet/results.json'), 'utf8')) as { results: { id: string; atropos: { status: string; bundle: string; digest: string } }[] };
  for (const r of bench.results) {
    it(`bench ${r.id} bundle => ${r.atropos.status}`, () => {
      const b = JSON.parse(readFileSync(join(repo, 'bench/testnet', r.atropos.bundle), 'utf8')) as Bundle;
      const v = verifyBundleOffline(b);
      expect(v.ok).toBe(true);
      expect(v.recomputed!.status).toBe(r.atropos.status);
      expect(v.recomputedDigest).toBe(r.atropos.digest);
    });
  }
});
