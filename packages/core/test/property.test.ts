import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { classify, type AccountFacts, type AdminRef, type Facts, type SignerFact } from '../src/index.js';
import { ADMIN_C, ISSUER, OTHER_G, SAC } from './helpers.js';

const weight = fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 3 }), fc.integer({ min: 0, max: 255 }));
const threshold = fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 0, max: 255 }));
const signer: fc.Arbitrary<SignerFact> = fc.record({ kind: fc.constantFrom('ed25519', 'preAuthTx', 'hashX', 'signedPayload'), key: fc.constant('K'), weight });
const acct = (id: string): fc.Arbitrary<AccountFacts> =>
  fc.record({
    id: fc.constant(id),
    exists: fc.boolean(),
    thresholds: fc.record({ master: weight, low: threshold, med: threshold, high: threshold }),
    signers: fc.array(signer, { maxLength: 4 }),
    numSubEntries: fc.integer({ min: 0, max: 5 }),
  });
const adminRef: fc.Arbitrary<AdminRef> = fc.oneof(
  fc.constant({ kind: 'account', id: ISSUER } as const),
  fc.constant({ kind: 'account', id: OTHER_G } as const),
  fc.constant({ kind: 'contract', id: ADMIN_C } as const),
  fc.constant({ kind: 'other', id: 'MXXX' } as const),
  fc.constant({ kind: 'missing' } as const),
);
const facts: fc.Arbitrary<Facts> = fc
  .record({
    contractTarget: fc.boolean(),
    targetIsSac: fc.boolean(),
    issuer: fc.option(acct(ISSUER), { nil: undefined }),
    sacState: fc.option(fc.constantFrom('live', 'archived', 'absent_proven', 'absent_unproven'), { nil: undefined }),
    admin: fc.option(adminRef, { nil: undefined }),
    adminAccount: fc.option(acct(OTHER_G), { nil: undefined }),
    adminContract: fc.option(fc.record({ id: fc.constant(ADMIN_C), exists: fc.boolean(), isStellarAsset: fc.constant(false) }), { nil: undefined }),
    offersComplete: fc.boolean(),
    offerIds: fc.array(fc.integer({ min: 1, max: 9 }).map(String), { maxLength: 2 }),
    allowances: fc.option(
      fc.record({
        maxEntryTTL: fc.option(fc.constantFrom(5, 20), { nil: null }),
        lockUpperBound: fc.option(fc.integer({ min: 0, max: 12 }), { nil: null }),
        eventWindow: fc.option(fc.record({ from: fc.integer({ min: 1, max: 12 }), to: fc.integer({ min: 0, max: 12 }) }), { nil: null }),
        liveSpenders: fc.array(fc.record({ spender: fc.constant(OTHER_G), amount: fc.constant('1'), liveUntil: fc.constant(11) }), { maxLength: 1 }),
        unreadSpenders: fc.array(fc.constant(OTHER_G), { maxLength: 1 }),
      }),
      { nil: undefined },
    ),
    evidenceErrors: fc.option(fc.array(fc.constant('e'), { minLength: 1, maxLength: 1 }), { nil: undefined }),
  })
  .map((g): Facts => {
    const f: Facts = {
      network: 'mainnet',
      pinLedger: 10,
      target: g.contractTarget ? { kind: 'contract', contractId: SAC, asset: { code: 'X', issuer: ISSUER } } : { kind: 'asset', code: 'X', issuer: ISSUER, contractId: SAC },
      offers: { complete: g.offersComplete, issuerSellingOfferIds: g.offerIds },
    };
    if (g.contractTarget) f.targetContract = { id: SAC, exists: true, isStellarAsset: g.targetIsSac };
    if (g.issuer) f.issuer = g.issuer;
    if (g.sacState) f.sac = g.sacState === 'absent_proven' || g.sacState === 'absent_unproven' ? { state: g.sacState } : g.admin ? { state: g.sacState, admin: g.admin } : { state: g.sacState };
    if (g.adminAccount) f.adminAccount = g.adminAccount;
    if (g.adminContract) f.adminContract = g.adminContract;
    if (g.allowances) f.allowances = g.allowances;
    if (g.evidenceErrors) f.evidenceErrors = g.evidenceErrors;
    return f;
  });

/**
 * Independent oracle, written without reusing paths.ts/weights.ts: an asset is capped iff every
 * way to create supply is provably shut. Any weight from ANY signer type that can reach
 * max(1, min(MED, HIGH)) counts as "not shut".
 */
function accountShut(a: AccountFacts | undefined): boolean {
  if (!a || !a.exists) return false;
  const total = a.thresholds.master + a.signers.reduce((s, x) => s + Math.max(0, x.weight), 0);
  return total < Math.max(1, Math.min(a.thresholds.med, a.thresholds.high));
}
/** No allowance granted by the issuer can still be live at the pin. */
function allowancesShut(f: Facts): boolean {
  const a = f.allowances;
  // Any recorded live or unreadable allowance is conflicting evidence: never shut, even for a SAC proven never deployed.
  if (a && (a.liveSpenders.length || a.unreadSpenders.length)) return false;
  if (f.sac?.state === 'absent_proven') return true;
  if (!a || a.liveSpenders.length || a.unreadSpenders.length || a.maxEntryTTL === null || a.lockUpperBound === null) return false;
  if (f.pinLedger >= a.lockUpperBound + a.maxEntryTTL) return true; // every possible allowance has expired
  const w = a.eventWindow;
  return !!w && w.from <= Math.max(1, f.pinLedger - a.maxEntryTTL + 1) && w.to >= Math.min(a.lockUpperBound, f.pinLedger);
}
function oracleCapped(f: Facts): boolean {
  if (f.evidenceErrors?.length) return false;
  if (f.targetContract && !f.targetContract.isStellarAsset) return false;
  if (!accountShut(f.issuer)) return false;
  if (!f.offers.complete || f.offers.issuerSellingOfferIds.length > 0) return false;
  if (!f.sac) return false;
  if (!allowancesShut(f)) return false;
  if (f.sac.state === 'absent_proven') return true; // future deploy => admin = issuer, which is shut
  if (f.sac.state !== 'live') return false;
  const ad = f.sac.admin;
  if (!ad || ad.kind !== 'account') return false;
  if (ad.id === ISSUER) return true;
  return !!f.adminAccount && f.adminAccount.id === ad.id && accountShut(f.adminAccount);
}

describe('property: no false green', () => {
  it('CAPPED  <=>  every mint path provably shut (independent oracle)', () => {
    fc.assert(
      fc.property(facts, (f) => {
        expect(classify(f).status === 'CAPPED').toBe(oracleCapped(f));
      }),
      { numRuns: 20000 },
    );
  });
  it('any open or unknown path => never CAPPED', () => {
    fc.assert(
      fc.property(facts, (f) => {
        const r = classify(f);
        if (r.paths.some((p) => p.state === 'open' || p.state === 'unknown')) expect(r.status).not.toBe('CAPPED');
        if (r.paths.some((p) => p.state === 'open')) expect(r.status).toBe(f.evidenceErrors?.length ? 'UNKNOWN' : 'MINTABLE');
        if (f.evidenceErrors?.length) expect(r.status).toBe('UNKNOWN');
      }),
      { numRuns: 20000 },
    );
  });
  it('monotone: opening a path (offer / signer / contract admin / archive / allowance / evidence error) never yields CAPPED', () => {
    fc.assert(
      fc.property(facts, fc.integer({ min: 0, max: 5 }), (f, which) => {
        const g = structuredClone(f);
        if (which === 0) g.offers.issuerSellingOfferIds.push('77');
        if (which === 1 && g.issuer) g.issuer.signers.push({ kind: 'ed25519', key: 'K', weight: 255 });
        if (which === 1 && !g.issuer) g.issuer = { id: ISSUER, exists: false, thresholds: { master: 0, low: 0, med: 0, high: 0 }, signers: [], numSubEntries: 0 };
        if (which === 2) g.sac = { state: 'live', admin: { kind: 'contract', id: ADMIN_C } };
        if (which === 3) g.sac = { state: 'archived', admin: { kind: 'account', id: ISSUER } };
        if (which === 4) {
          if (g.sac?.state === 'absent_proven') g.sac = { state: 'live', admin: { kind: 'account', id: ISSUER } };
          g.allowances = { maxEntryTTL: 20, lockUpperBound: 5, eventWindow: { from: 1, to: 10 }, liveSpenders: [{ spender: OTHER_G, amount: '1', liveUntil: 11 }], unreadSpenders: [] };
        }
        if (which === 5) g.evidenceErrors = ['tampered'];
        expect(classify(g).status).not.toBe('CAPPED');
      }),
      { numRuns: 20000 },
    );
  });
});
