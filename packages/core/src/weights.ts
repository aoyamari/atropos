import type { AccountFacts } from './types.js';

/**
 * Can an account still authorize operations?
 *
 * Rules (stellar-core + soroban host, verified on testnet Protocol 30, see evidence/uji-b-c16-testnet.json):
 *  - A signer with weight 0 never contributes (master_weight=0 disables the master key).
 *  - The required weight is max(threshold, 1): with thresholds 0/0/0 and no weight>0 signer,
 *    classic payments (tx_bad_auth / op_bad_auth) AND SAC.mint (Error(Auth, InvalidAction)) are rejected.
 *  - Minting (payment / SAC.mint) needs MED. Re-keying (set_options signers/thresholds) needs HIGH,
 *    and a re-keyed account can then mint. So the account is "live" if total weight reaches
 *    max(MED,1) OR max(HIGH,1).
 *
 * "strong" weight = master + ed25519 + ed25519-signed-payload signers (a known key holder can sign anything).
 * pre-auth-tx and hash(x) signers authorize something we cannot see from the ledger
 * (a specific pre-signed tx, or whoever knows a preimage), so reaching the threshold only with
 * them is reported separately and is never treated as closed.
 */
export type Authority = 'yes' | 'preauth' | 'hashx' | 'preauth+hashx' | 'no';

export interface AuthorityReport {
  authority: Authority;
  needed: number; // min(max(med,1), max(high,1))
  strong: number;
  preAuth: number;
  hashX: number;
}

export function authorityOf(acc: AccountFacts): AuthorityReport {
  const needed = Math.min(Math.max(acc.thresholds.med, 1), Math.max(acc.thresholds.high, 1));
  if (!acc.exists) return { authority: 'no', needed, strong: 0, preAuth: 0, hashX: 0 };
  let strong = acc.thresholds.master;
  let preAuth = 0;
  let hashX = 0;
  for (const s of acc.signers) {
    if (s.weight <= 0) continue;
    if (s.kind === 'ed25519' || s.kind === 'signedPayload') strong += s.weight;
    else if (s.kind === 'preAuthTx') preAuth += s.weight;
    else hashX += s.weight;
  }
  let authority: Authority;
  if (strong >= needed) authority = 'yes';
  else if (strong + preAuth >= needed && strong + hashX >= needed) authority = preAuth > 0 && hashX > 0 ? 'preauth+hashx' : preAuth > 0 ? 'preauth' : 'hashx';
  else if (strong + preAuth >= needed) authority = 'preauth';
  else if (strong + hashX >= needed) authority = 'hashx';
  else if (strong + preAuth + hashX >= needed) authority = 'preauth+hashx';
  else authority = 'no';
  return { authority, needed, strong, preAuth, hashX };
}

export function describeAuthority(acc: AccountFacts, r: AuthorityReport): string {
  const t = acc.thresholds;
  const kinds = acc.signers.filter((s) => s.weight > 0).map((s) => `${s.kind}:${s.weight}`);
  return `master=${t.master} low/med/high=${t.low}/${t.med}/${t.high} signers=[${kinds.join(', ')}] strong=${r.strong} needed=${r.needed}`;
}
