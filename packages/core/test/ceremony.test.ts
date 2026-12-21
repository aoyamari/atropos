import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkCeremonyTxs, classify, metaChanges, validateBundle, type TxEvidence } from '../src/index.js';
import { cappedFacts, closedAllowances } from './helpers.js';

// Real testnet transactions from the golden demo run (docs/golden-run): lock tx for issuerA+issuerB at ledger
// 6358406, then dave deploys SAC_B at ledger 6358409. Recorded with RPC getTransaction.
const G = JSON.parse(readFileSync(new URL('./data/golden-demo-txs.json', import.meta.url), 'utf8')) as { issuer: string; issuerA: string; sac: string; txs: TxEvidence[] };
const TESTNET = 'Test SDF Network ; September 2015';
const PUBNET = 'Public Global Stellar Network ; September 2015';
const lock = G.txs.find((t) => t.role === 'issuer_lock')!;
const deploy = G.txs.find((t) => t.role === 'sac_deploy')!;
const PIN = 6_400_000;

describe('ceremony tx evidence (real testnet meta)', () => {
  it('lock before deploy: both ledgers recovered from tx meta, no errors', () => {
    expect(checkCeremonyTxs(TESTNET, PIN, G.issuer, G.sac, G.txs)).toEqual({ lockLedger: 6358406, deployLedger: 6358409, errors: [] });
  });
  it('meta walker sees the issuer update and the SAC instance creation', () => {
    expect(metaChanges(lock.resultMetaXdr).filter((c) => c.type === 'updated').length).toBeGreaterThanOrEqual(2);
    expect(metaChanges(deploy.resultMetaXdr).some((c) => c.type === 'created')).toBe(true);
  });
  it('wrong network passphrase => hash mismatch', () => {
    const r = checkCeremonyTxs(PUBNET, PIN, G.issuer, G.sac, G.txs);
    expect(r.lockLedger).toBeNull();
    expect(r.errors.join()).toMatch(/hash does not match/);
  });
  it('tampered hash or ledger is refused', () => {
    expect(checkCeremonyTxs(TESTNET, PIN, G.issuer, G.sac, [{ ...lock, hash: '0'.repeat(64) }]).errors.join()).toMatch(/hash does not match/);
    expect(checkCeremonyTxs(TESTNET, PIN, G.issuer, G.sac, [{ ...lock, ledger: lock.ledger - 1 }]).errors.join()).toMatch(/no setOptions by the issuer/);
    expect(checkCeremonyTxs(TESTNET, PIN, G.issuer, G.sac, [{ ...deploy, ledger: deploy.ledger + 5 }]).errors.join()).toMatch(/no createStellarAssetContract/);
  });
  it('tx after the pin is refused', () => {
    expect(checkCeremonyTxs(TESTNET, 6358407, G.issuer, G.sac, G.txs).errors.join()).toMatch(/> pin/);
  });
  it('a tx filed under the wrong role does not show what the role claims', () => {
    const r = checkCeremonyTxs(TESTNET, PIN, G.issuer, G.sac, [{ ...deploy, role: 'issuer_lock' }, { ...lock, role: 'sac_deploy' }]);
    expect(r.errors.join()).toMatch(/no setOptions by the issuer/);
    expect(r.errors.join()).toMatch(/no createStellarAssetContract/);
  });
  it('deploy tx for a different SAC is refused', () => {
    expect(checkCeremonyTxs(TESTNET, PIN, G.issuer, 'CD25MNVTZDL4Y3XBCPCJXGXATV5WUHHOWMYFF4YBEGU5FCPGMYTVG5JY', [deploy]).errors.join()).toMatch(/no createStellarAssetContract/);
  });
  it('duplicate role is refused', () => {
    expect(checkCeremonyTxs(TESTNET, PIN, G.issuer, G.sac, [lock, lock]).errors.join()).toMatch(/more than once/);
  });
  it('schema: ceremonyTxs optional, but must be well-formed when present', () => {
    const bundle = JSON.parse(readFileSync(new URL('../../../docs/golden-run/demo-bundle-B.json', import.meta.url), 'utf8'));
    expect(validateBundle(bundle)).toEqual([]);
    expect(validateBundle({ ...bundle, evidence: { ...bundle.evidence, ceremonyTxs: [{ role: 'x' }] } })).toContain('evidence.ceremonyTxs malformed');
    expect(validateBundle({ ...bundle, evidence: { ...bundle.evidence, ceremonyTxs: G.txs } })).toEqual([]);
  });
});

describe('P9 closed by a ceremony', () => {
  const recent = closedAllowances({ eventWindow: null, lockUpperBound: 95 }); // recent lock, no event coverage
  it('recent lock, live SAC, no ceremony => UNKNOWN', () => expect(classify(cappedFacts({ allowances: recent })).status).toBe('UNKNOWN'));
  it('recent lock, live SAC, SAC created after the lock => CAPPED', () => {
    const r = classify(cappedFacts({ allowances: { ...recent, sacCreatedAfterLock: { lockLedger: 50, deployLedger: 60 } } }));
    expect(r.status).toBe('CAPPED');
    expect(r.paths.find((p) => p.id === 'P9')?.detail).toMatch(/ceremony/);
  });
  it('a live allowance still wins over a ceremony claim (fail towards MINTABLE)', () => {
    const r = classify(cappedFacts({ allowances: { ...recent, sacCreatedAfterLock: { lockLedger: 50, deployLedger: 60 }, liveSpenders: [{ spender: 'GX', amount: '1', liveUntil: 200 }] } }));
    expect(r.status).toBe('MINTABLE');
  });
  it('a ceremony never helps an issuer that can still sign', () => {
    const f = cappedFacts({ allowances: { ...recent, sacCreatedAfterLock: { lockLedger: 50, deployLedger: 60 } } });
    f.issuer = { ...f.issuer!, thresholds: { master: 1, low: 0, med: 0, high: 0 } };
    expect(classify(f).status).toBe('MINTABLE');
  });
});
