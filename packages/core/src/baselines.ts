/* eslint-disable @typescript-eslint/no-explicit-any -- Horizon JSON */
/**
 * Baseline checkers that only look at the issuer's Horizon /accounts record.
 * Both treat "issuer account not found" as burned/capped (the common "merge the issuer to lock it" belief);
 * results.md reports what changes if that heuristic is dropped.
 */
export type BaselineVerdict = 'green' | 'red';

/** B0 Naive Horizon: master_weight == 0 => capped. */
export function b0Naive(issuer: string, account: any | null): { verdict: BaselineVerdict; why: string } {
  if (!account) return { verdict: 'green', why: 'issuer not found (treated as burned)' };
  const master = account.signers?.find((s: any) => s.key === issuer)?.weight ?? 0;
  return master === 0 ? { verdict: 'green', why: 'master_weight=0' } : { verdict: 'red', why: `master_weight=${master}` };
}

/**
 * B1 Strict Horizon: sum of ALL signer weights (master, ed25519, pre-auth, hash(x), signed-payload)
 * vs max(1, min(MED, HIGH)), i.e. "can any signer set still pay or re-key?". No SAC admin, offers or archive checks.
 */
export function b1Strict(issuer: string, account: any | null): { verdict: BaselineVerdict; why: string } {
  if (!account) return { verdict: 'green', why: 'issuer not found (treated as burned)' };
  const total = (account.signers ?? []).reduce((s: number, x: any) => s + Math.max(0, Number(x.weight) || 0), 0);
  const t = account.thresholds ?? {};
  const needed = Math.max(1, Math.min(Number(t.med_threshold) || 0, Number(t.high_threshold) || 0));
  return total >= needed ? { verdict: 'red', why: `signer weight ${total} >= ${needed}` } : { verdict: 'green', why: `signer weight ${total} < ${needed}` };
}

/**
 * B2 Horizon+: B1, plus (a) the issuer's open Horizon offers that sell the asset count as mintable and
 * (b) a missing issuer account is NOT treated as capped. Still Horizon-only: no SAC admin / allowance /
 * archive checks.
 */
export function b2HorizonPlus(issuer: string, account: any | null, offers: any[] | null, asset: { code: string; issuer: string }): { verdict: BaselineVerdict; why: string } {
  if (!account) return { verdict: 'red', why: 'issuer not found (re-creatable by key holder)' };
  const b1 = b1Strict(issuer, account);
  if (b1.verdict === 'red') return b1;
  if (offers === null) return { verdict: 'red', why: 'offer list unavailable' };
  const selling = offers.filter((o) => o?.selling?.asset_code === asset.code && o?.selling?.asset_issuer === asset.issuer);
  if (selling.length) return { verdict: 'red', why: `${selling.length} open issuer sell offer(s)` };
  return { verdict: 'green', why: `${b1.why}; no issuer sell offers` };
}
