import { describe, expect, it } from 'vitest';
import { classify, type Facts, type ReasonCode } from '../src/index.js';
import { account, ADMIN_C, cappedFacts, closedAllowances, ISSUER, MAX_TTL, OTHER_G, SAC } from './helpers.js';

const codes = (f: Facts) => [...new Set(classify(f).reasons.map((r) => r.code))].sort();
const expectVerdict = (f: Facts, status: string, reasons: ReasonCode[]) => {
  const r = classify(f);
  expect(r.status).toBe(status);
  expect(codes(f)).toEqual([...reasons].sort());
  expect(r.exitCode).toBe({ CAPPED: 0, MINTABLE: 10, UNKNOWN: 20 }[status]);
  expect(r.paths.map((p) => p.id)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9']);
};

describe('classify', () => {
  it('locked issuer + SAC admin = issuer + no offers => CAPPED', () => expectVerdict(cappedFacts(), 'CAPPED', []));
  it('active issuer signer => MINTABLE ACTIVE_SIGNERS', () =>
    expectVerdict(cappedFacts({ issuer: account(ISSUER, { thresholds: { master: 1, low: 1, med: 1, high: 1 } }) }), 'MINTABLE', ['ACTIVE_SIGNERS']));
  it('SAC admin is a contract => UNKNOWN DELEGATED_CONTRACT (never green)', () =>
    expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'contract', id: ADMIN_C } }, adminContract: { id: ADMIN_C, exists: true, isStellarAsset: false } }), 'UNKNOWN', ['DELEGATED_CONTRACT']));
  it('SAC admin is a contract without evidence => still UNKNOWN', () =>
    expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'contract', id: ADMIN_C } } }), 'UNKNOWN', ['DELEGATED_CONTRACT']));
  it('SAC admin contract missing on-ledger => UNKNOWN NONEXISTENT_ADMIN_CONTRACT', () =>
    expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'contract', id: ADMIN_C } }, adminContract: { id: ADMIN_C, exists: false, isStellarAsset: false } }), 'UNKNOWN', ['NONEXISTENT_ADMIN_CONTRACT']));
  it('SAC admin = other live G => MINTABLE SAC_ADMIN_ACCOUNT', () =>
    expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'account', id: OTHER_G } }, adminAccount: account(OTHER_G, { thresholds: { master: 1, low: 0, med: 0, high: 0 } }) }), 'MINTABLE', ['SAC_ADMIN_ACCOUNT']));
  it('SAC admin = other locked G => CAPPED', () =>
    expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'account', id: OTHER_G } }, adminAccount: account(OTHER_G) }), 'CAPPED', []));
  it('SAC admin = G with no account => UNKNOWN NONEXISTENT_ADMIN_ACCOUNT', () =>
    expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'account', id: OTHER_G } }, adminAccount: account(OTHER_G, { exists: false }) }), 'UNKNOWN', ['NONEXISTENT_ADMIN_ACCOUNT']));
  it('SAC admin = other G with no evidence => UNKNOWN EVIDENCE_INCOMPLETE', () =>
    expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'account', id: OTHER_G } } }), 'UNKNOWN', ['EVIDENCE_INCOMPLETE']));
  it('open issuer sell offer on a locked issuer => MINTABLE OPEN_ISSUER_OFFERS', () =>
    expectVerdict(cappedFacts({ offers: { complete: true, issuerSellingOfferIds: ['42'] } }), 'MINTABLE', ['OPEN_ISSUER_OFFERS']));
  it('offer list not verifiable => UNKNOWN EVIDENCE_INCOMPLETE', () =>
    expectVerdict(cappedFacts({ offers: { complete: false, issuerSellingOfferIds: [] } }), 'UNKNOWN', ['EVIDENCE_INCOMPLETE']));
  it('archived SAC => UNKNOWN ARCHIVED_OR_UNVERIFIABLE_SAC even with admin = issuer', () =>
    expectVerdict(cappedFacts({ sac: { state: 'archived', admin: { kind: 'account', id: ISSUER } } }), 'UNKNOWN', ['ARCHIVED_OR_UNVERIFIABLE_SAC']));
  it('no SAC and no proof it was never deployed => UNKNOWN', () =>
    expectVerdict(cappedFacts({ sac: { state: 'absent_unproven' } }), 'UNKNOWN', ['ARCHIVED_OR_UNVERIFIABLE_SAC']));
  it('no SAC, never-deployed proven, locked issuer => CAPPED', () => expectVerdict(cappedFacts({ sac: { state: 'absent_proven' } }), 'CAPPED', []));
  it('no SAC evidence at all => UNKNOWN', () => {
    const f = cappedFacts();
    delete f.sac;
    expectVerdict(f, 'UNKNOWN', ['ARCHIVED_OR_UNVERIFIABLE_SAC']);
  });
  it('SAC instance without Admin key => UNKNOWN', () => expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'missing' } } }), 'UNKNOWN', ['ARCHIVED_OR_UNVERIFIABLE_SAC']));
  it('SAC admin is an exotic address type => UNKNOWN', () => expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'other', id: 'M...' } } }), 'UNKNOWN', ['ARCHIVED_OR_UNVERIFIABLE_SAC']));
  it('merged issuer => MINTABLE MERGED_ISSUER', () => {
    const r = classify(cappedFacts({ issuer: account(ISSUER, { exists: false }), sac: { state: 'absent_proven' } }));
    expect(r.status).toBe('MINTABLE');
    expect(r.reasons.map((x) => x.code)).toContain('MERGED_ISSUER');
  });
  it('pre-auth only => UNKNOWN PREAUTH_OR_HASHX_SIGNER', () =>
    expectVerdict(cappedFacts({ issuer: account(ISSUER, { thresholds: { master: 0, low: 1, med: 1, high: 1 }, signers: [{ kind: 'preAuthTx', key: 'T', weight: 1 }] }) }), 'UNKNOWN', ['PREAUTH_OR_HASHX_SIGNER']));
  it('hash(x) on a G admin => UNKNOWN PREAUTH_OR_HASHX_SIGNER', () =>
    expectVerdict(cappedFacts({ sac: { state: 'live', admin: { kind: 'account', id: OTHER_G } }, adminAccount: account(OTHER_G, { thresholds: { master: 0, low: 1, med: 1, high: 1 }, signers: [{ kind: 'hashX', key: 'X', weight: 1 }] }) }), 'UNKNOWN', ['PREAUTH_OR_HASHX_SIGNER']));
  it('non-SAC contract target => UNKNOWN DELEGATED_CONTRACT', () =>
    expectVerdict({ network: 'mainnet', pinLedger: 1, target: { kind: 'contract', contractId: ADMIN_C }, targetContract: { id: ADMIN_C, exists: true, isStellarAsset: false }, offers: { complete: true, issuerSellingOfferIds: [] } }, 'UNKNOWN', ['DELEGATED_CONTRACT']));
  it('MINTABLE dominates UNKNOWN', () => {
    const f = cappedFacts({ sac: { state: 'archived', admin: { kind: 'contract', id: ADMIN_C } }, offers: { complete: true, issuerSellingOfferIds: ['1'] } });
    expect(classify(f).status).toBe('MINTABLE');
  });
  it('is deterministic', () => {
    const f = cappedFacts({ target: { kind: 'asset', code: 'X', issuer: ISSUER, contractId: SAC } });
    expect(JSON.stringify(classify(f))).toBe(JSON.stringify(classify(structuredClone(f))));
  });
});

describe('P9 SAC issuer allowances', () => {
  it('a live allowance from the locked issuer => MINTABLE ISSUER_SAC_ALLOWANCES', () =>
    expectVerdict(cappedFacts({ allowances: closedAllowances({ liveSpenders: [{ spender: OTHER_G, amount: '1000', liveUntil: 200 }] }) }), 'MINTABLE', ['ISSUER_SAC_ALLOWANCES']));
  it('no allowance evidence on a live SAC => UNKNOWN UNVERIFIABLE_SAC_ALLOWANCES (never green)', () => {
    const f = cappedFacts();
    delete f.allowances;
    expectVerdict(f, 'UNKNOWN', ['UNVERIFIABLE_SAC_ALLOWANCES']);
  });
  it('event window too short (RPC retention) and lock is recent => UNKNOWN', () =>
    expectVerdict(cappedFacts({ allowances: closedAllowances({ eventWindow: { from: 50, to: 100 } }) }), 'UNKNOWN', ['UNVERIFIABLE_SAC_ALLOWANCES']));
  it('event window ends before the lock => UNKNOWN', () =>
    expectVerdict(cappedFacts({ allowances: closedAllowances({ eventWindow: { from: 1, to: 80 } }) }), 'UNKNOWN', ['UNVERIFIABLE_SAC_ALLOWANCES']));
  it('spender seen in events but its allowance entry was not read => UNKNOWN', () =>
    expectVerdict(cappedFacts({ allowances: closedAllowances({ unreadSpenders: [OTHER_G] }) }), 'UNKNOWN', ['UNVERIFIABLE_SAC_ALLOWANCES']));
  it('maxEntryTTL missing => UNKNOWN', () => expectVerdict(cappedFacts({ allowances: closedAllowances({ maxEntryTTL: null, eventWindow: null }) }), 'UNKNOWN', ['UNVERIFIABLE_SAC_ALLOWANCES']));
  it('time bound: pin beyond lockUpperBound + maxEntryTTL - 1 => P9 closed without events', () => {
    const lock = 1000;
    expectVerdict(cappedFacts({ pinLedger: lock + MAX_TTL, allowances: closedAllowances({ lockUpperBound: lock, eventWindow: null }) }), 'CAPPED', []);
    expectVerdict(cappedFacts({ pinLedger: lock + MAX_TTL - 1, allowances: closedAllowances({ lockUpperBound: lock, eventWindow: null }) }), 'UNKNOWN', ['UNVERIFIABLE_SAC_ALLOWANCES']);
  });
  it('SAC never deployed (proven) => P9 closed with no allowance evidence', () => {
    const f = cappedFacts({ sac: { state: 'absent_proven' } });
    delete f.allowances;
    expectVerdict(f, 'CAPPED', []);
  });
  it('issuer still able to sign => P9 n/a (P1 already MINTABLE)', () => {
    const r = classify(cappedFacts({ issuer: account(ISSUER, { thresholds: { master: 1, low: 0, med: 0, high: 0 } }), allowances: undefined }));
    expect(r.paths.find((p) => p.id === 'P9')!.state).toBe('n/a');
    expect(r.status).toBe('MINTABLE');
  });
});

describe('P0 evidence integrity', () => {
  it('any evidence error => UNKNOWN EVIDENCE_INCOMPLETE on P0, even if every path is closed', () => {
    const r = classify(cappedFacts({ evidenceErrors: ['observation after pin'] }));
    expect(r.status).toBe('UNKNOWN');
    expect(r.integrity).toEqual({ ok: false, errors: ['observation after pin'] });
    expect(r.reasons[0]).toMatchObject({ code: 'EVIDENCE_INCOMPLETE', path: 'P0' });
    expect(r.paths.map((p) => p.id)).not.toContain('P0');
  });
  it('a clean CAPPED reports integrity ok', () => expect(classify(cappedFacts()).integrity).toEqual({ ok: true, errors: [] }));
});
