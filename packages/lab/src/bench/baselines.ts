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
