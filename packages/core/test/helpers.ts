import type { AccountFacts, Facts } from '../src/index.js';

export const ISSUER = 'GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY';
export const OTHER_G = 'GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q';
export const SAC = 'CD25MNVTZDL4Y3XBCPCJXGXATV5WUHHOWMYFF4YBEGU5FCPGMYTVG5JY';
export const ADMIN_C = 'CCOQM6S7ICIUWA225O5PSJWUBEMXGFSSW2PQFO6FP4DQEKMS5DASRGRR';

export function account(id: string, over: Partial<AccountFacts> = {}): AccountFacts {
  return { id, exists: true, thresholds: { master: 0, low: 0, med: 0, high: 0 }, signers: [], numSubEntries: 0, ...over };
}

export const MAX_TTL = 3_110_400;
/** Allowance evidence that closes P9: approve events scanned over the whole window where a live allowance could start. */
export function closedAllowances(over: Partial<NonNullable<Facts['allowances']>> = {}): NonNullable<Facts['allowances']> {
  return { maxEntryTTL: MAX_TTL, lockUpperBound: 90, eventWindow: { from: 1, to: 100 }, liveSpenders: [], unreadSpenders: [], ...over };
}

/** A fully locked, SAC-admin=issuer, no-offers asset: the canonical CAPPED case. */
export function cappedFacts(over: Partial<Facts> = {}): Facts {
  return {
    network: 'mainnet',
    pinLedger: 100,
    target: { kind: 'asset', code: 'BLND', issuer: ISSUER, contractId: SAC },
    issuer: account(ISSUER),
    sac: { state: 'live', admin: { kind: 'account', id: ISSUER } },
    offers: { complete: true, issuerSellingOfferIds: [] },
    allowances: closedAllowances(),
    ...over,
  };
}
