import { authorityOf, describeAuthority } from './weights.js';
import type { AccountFacts, Facts, PathId, PathResult, PathState, ReasonCode } from './types.js';
import { PATH_TITLES } from './types.js';

const p = (id: PathId, state: PathState, detail: string, reason?: ReasonCode): PathResult =>
  reason ? { id, title: PATH_TITLES[id], state, reason, detail } : { id, title: PATH_TITLES[id], state, detail };

const short = (s: string) => (s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s);

/** P1/P2/P3 for one account (issuer or G admin). `who` labels the detail text. */
function accountPaths(acc: AccountFacts, who: string, openReason: ReasonCode): { p1: [PathState, string, ReasonCode?]; p2: [PathState, string, ReasonCode?]; p3: [PathState, string, ReasonCode?] } {
  const r = authorityOf(acc);
  const d = `${who} ${short(acc.id)}: ${describeAuthority(acc, r)}`;
  const preHas = acc.signers.some((s) => s.kind === 'preAuthTx' && s.weight > 0);
  const hxHas = acc.signers.some((s) => s.kind === 'hashX' && s.weight > 0);
  if (r.authority === 'yes') {
    return {
      p1: ['open', d, openReason],
      p2: [preHas ? 'open' : 'closed', preHas ? `${who} has pre-auth signers (authority already open via P1)` : `${who}: no pre-auth signers`, preHas ? openReason : undefined],
      p3: [hxHas ? 'open' : 'closed', hxHas ? `${who} has hash(x) signers (authority already open via P1)` : `${who}: no hash(x) signers`, hxHas ? openReason : undefined],
    };
  }
  const pre = r.authority === 'preauth' || r.authority === 'preauth+hashx';
  const hx = r.authority === 'hashx' || r.authority === 'preauth+hashx';
  return {
    p1: ['closed', d],
    p2: pre ? ['unknown', `${who}: threshold reachable only with pre-auth-tx signer weight ${r.preAuth}`, 'PREAUTH_OR_HASHX_SIGNER'] : ['closed', preHas ? `${who}: pre-auth weight ${r.preAuth} cannot reach ${r.needed}` : `${who}: no pre-auth signers`],
    p3: hx ? ['unknown', `${who}: threshold reachable only with hash(x) signer weight ${r.hashX}`, 'PREAUTH_OR_HASHX_SIGNER'] : ['closed', hxHas ? `${who}: hash(x) weight ${r.hashX} cannot reach ${r.needed}` : `${who}: no hash(x) signers`],
  };
}

const RANK: Record<PathState, number> = { 'n/a': 0, closed: 1, unknown: 2, open: 3 };
function worst(a: [PathState, string, ReasonCode?], b?: [PathState, string, ReasonCode?]): [PathState, string, ReasonCode?] {
  if (!b) return a;
  if (RANK[b[0]] > RANK[a[0]]) return [b[0], `${b[1]}; ${a[1]}`, b[2]];
  return [a[0], b[0] === 'n/a' ? a[1] : `${a[1]}; ${b[1]}`, a[2]];
}

/** Evaluate every mint path P1..P8. Pure. */
export function evaluatePaths(f: Facts): PathResult[] {
  const out: PathResult[] = [];

  // ---- Non-SAC contract target: everything is delegated to contract code. ----
  if (f.target.kind === 'contract' && f.targetContract && !f.targetContract.isStellarAsset) {
    const c = f.targetContract;
    for (const id of ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'] as PathId[]) out.push(p(id, 'n/a', 'target is not a Stellar Asset Contract'));
    out.push(
      c.exists
        ? p('P8', 'unknown', `contract ${short(c.id)} is a custom token: mint rules live in its code (delegated issuance, not audited by Atropos)`, 'DELEGATED_CONTRACT')
        : p('P8', 'unknown', `contract ${short(c.id)} has no instance on-ledger`, 'NONEXISTENT_ADMIN_CONTRACT'),
    );
    out.push(p('P9', 'n/a', 'target is not a Stellar Asset Contract'));
    return out;
  }

  const issuer = f.issuer;
  // ---- P7: merged / non-existent issuer ----
  let p7: PathResult;
  if (!issuer) p7 = p('P7', 'unknown', 'issuer account evidence missing', 'EVIDENCE_INCOMPLETE');
  else if (!issuer.exists) p7 = p('P7', 'open', `issuer ${short(issuer.id)} does not exist on-ledger: its key holder can re-create it (master weight 1) and mint`, 'MERGED_ISSUER');
  else p7 = p('P7', 'closed', `issuer ${short(issuer.id)} exists`);

  // ---- P1..P3 for the issuer ----
  let p1: [PathState, string, ReasonCode?] = ['n/a', 'issuer missing'];
  let p2: [PathState, string, ReasonCode?] = ['n/a', 'issuer missing'];
  let p3: [PathState, string, ReasonCode?] = ['n/a', 'issuer missing'];
  if (issuer && issuer.exists) {
    const a = accountPaths(issuer, 'issuer', 'ACTIVE_SIGNERS');
    p1 = a.p1;
    p2 = a.p2;
    p3 = a.p3;
  }

  // ---- P5: SAC instance state; P4/P8: admin ----
  let p4: PathResult;
  let p5: PathResult;
  let p8: PathResult = p('P8', 'n/a', 'SAC admin is not a contract');
  const sac = f.sac;
  const issuerId = issuer?.id ?? (f.target.kind === 'asset' ? f.target.issuer : f.target.asset?.issuer);
  if (!sac) {
    p5 = p('P5', 'unknown', 'no SAC instance evidence', 'ARCHIVED_OR_UNVERIFIABLE_SAC');
    p4 = p('P4', 'unknown', 'SAC admin unknown', 'ARCHIVED_OR_UNVERIFIABLE_SAC');
  } else {
    switch (sac.state) {
      case 'live':
        p5 = p('P5', 'closed', 'SAC instance live and readable at the pinned ledger');
        break;
      case 'archived':
        // Strict default: archived instance => UNKNOWN even when the archived admin is readable,
        // because anyone can restore it and the verdict should not depend on archived state.
        p5 = p('P5', 'unknown', 'SAC instance is ARCHIVED (liveUntilLedgerSeq < pin; 0 = evicted to hot archive); anyone can restore it', 'ARCHIVED_OR_UNVERIFIABLE_SAC');
        break;
      case 'absent_proven':
        p5 = p('P5', 'closed', 'SAC never deployed: no instance entry and createStellarAssetContract simulates OK at the pinned ledger; a future deploy sets Admin = issuer');
        break;
      case 'absent_unproven':
        p5 = p('P5', 'unknown', 'no SAC instance entry and no proof it was never deployed (could be archived out of reach)', 'ARCHIVED_OR_UNVERIFIABLE_SAC');
        break;
    }
    // Effective admin. A never-deployed SAC gets Admin = issuer at deploy time.
    const admin = sac.state === 'absent_proven' ? ({ kind: 'account', id: issuerId ?? '' } as const) : sac.admin;
    if (!admin) {
      p4 = p('P4', 'unknown', 'SAC admin not readable', 'ARCHIVED_OR_UNVERIFIABLE_SAC');
    } else if (admin.kind === 'missing') {
      p4 = p('P4', 'unknown', 'SAC instance has no Admin entry', 'ARCHIVED_OR_UNVERIFIABLE_SAC');
    } else if (admin.kind === 'other') {
      p4 = p('P4', 'unknown', `SAC admin ${short(admin.id)} is an unsupported address type`, 'ARCHIVED_OR_UNVERIFIABLE_SAC');
    } else if (admin.kind === 'contract') {
      p4 = p('P4', 'n/a', `SAC admin is contract ${short(admin.id)} (see P8)`);
      const c = f.adminContract;
      if (!c || c.id !== admin.id) p8 = p('P8', 'unknown', `SAC admin contract ${short(admin.id)}: no evidence`, 'DELEGATED_CONTRACT');
      else if (!c.exists) p8 = p('P8', 'unknown', `SAC admin contract ${short(admin.id)} has no instance on-ledger`, 'NONEXISTENT_ADMIN_CONTRACT');
      else p8 = p('P8', 'unknown', `SAC admin is contract ${short(admin.id)}: delegated issuance by design; mint rules live in contract code (not audited)`, 'DELEGATED_CONTRACT');
    } else if (admin.id === issuerId) {
      // Admin = issuer: SAC.mint needs the issuer's MED authority, same as P1..P3.
      const st: PathState = p1[0] === 'open' || p2[0] === 'open' || p3[0] === 'open' ? 'open' : p2[0] === 'unknown' || p3[0] === 'unknown' ? 'unknown' : issuer?.exists ? 'closed' : 'open';
      const reason: ReasonCode | undefined = st === 'open' ? (issuer?.exists ? 'ACTIVE_SIGNERS' : 'MERGED_ISSUER') : st === 'unknown' ? 'PREAUTH_OR_HASHX_SIGNER' : undefined;
      p4 = p('P4', st, `SAC Admin = issuer${sac.state === 'absent_proven' ? ' (at future deploy)' : ''}; SAC.mint needs issuer MED auth (see P1–P3/P7)`, reason);
    } else {
      // Admin is another G account: evaluate it like the issuer.
      const a = f.adminAccount;
      if (!a || a.id !== admin.id) {
        p4 = p('P4', 'unknown', `SAC admin account ${short(admin.id)}: no evidence`, 'EVIDENCE_INCOMPLETE');
      } else if (!a.exists) {
        p4 = p('P4', 'unknown', `SAC admin ${short(a.id)} has no account on-ledger: its key holder can create it and mint`, 'NONEXISTENT_ADMIN_ACCOUNT');
      } else {
        const ap = accountPaths(a, 'SAC admin', 'SAC_ADMIN_ACCOUNT');
        p4 = p('P4', ap.p1[0], ap.p1[1], ap.p1[2]);
        p2 = worst(p2, ap.p2[0] === 'closed' ? undefined : ap.p2);
        p3 = worst(p3, ap.p3[0] === 'closed' ? undefined : ap.p3);
      }
    }
  }

  // ---- P6: issuer's open sell offers of its own asset ----
  let p6: PathResult;
  if (f.offers.issuerSellingOfferIds.length > 0) p6 = p('P6', 'open', `issuer has ${f.offers.issuerSellingOfferIds.length} open sell offer(s) of this asset (ids ${f.offers.issuerSellingOfferIds.slice(0, 5).join(', ')}): filling them mints new supply without any new issuer signature`, 'OPEN_ISSUER_OFFERS');
  else if (!f.offers.complete) p6 = p('P6', 'unknown', 'issuer offer list could not be fully verified', 'EVIDENCE_INCOMPLETE');
  else p6 = p('P6', 'closed', 'issuer has no open sell offers of this asset');

  const p9 = evaluateAllowances(f, issuer, p1[0], p2[0], p3[0]);
  out.push(p('P1', p1[0], p1[1], p1[2]), p('P2', p2[0], p2[1], p2[2]), p('P3', p3[0], p3[1], p3[2]), p4, p5, p6, p7, p8, p9);
  return out;
}

/**
 * P9: SAC allowances with from = issuer. Verified on testnet (evidence/uji-p9-allowance-testnet.json):
 * an allowance granted before the lock lets the spender call transfer_from(spender, issuer, to, amount)
 * after the lock, and that creates new supply. Allowances sit in TEMPORARY storage keyed by spender, so
 * they cannot be enumerated; RPC event retention (~7 days) is far shorter than maxEntryTTL (~180 days).
 */
function evaluateAllowances(f: Facts, issuer: AccountFacts | undefined, s1: PathState, s2: PathState, s3: PathState): PathResult {
  const sac = f.sac;
  if (!issuer || !issuer.exists) return p('P9', 'n/a', 'issuer account missing (see P7)');
  if (s1 === 'open' || s2 !== 'closed' || s3 !== 'closed') return p('P9', 'n/a', 'issuer can still authorize (or may), so it can grant allowances: see P1–P3');
  const a = f.allowances;
  // Positive or unresolved allowance evidence is judged FIRST: "never deployed" must not hide it.
  if (a && a.liveSpenders.length > 0) {
    const x = a.liveSpenders[0]!;
    return p('P9', 'open', `${a.liveSpenders.length} live allowance(s) from the issuer, e.g. spender ${short(x.spender)} amount ${x.amount} until ledger ${x.liveUntil}: transfer_from(spender, issuer, to) mints new supply`, 'ISSUER_SAC_ALLOWANCES');
  }
  if (a && a.unreadSpenders.length > 0) return p('P9', 'unknown', `${a.unreadSpenders.length} spender(s) seen in approve events without allowance-entry evidence`, 'UNVERIFIABLE_SAC_ALLOWANCES');
  if (sac?.state === 'absent_proven') return p('P9', 'closed', 'SAC never deployed: no allowance can exist, and the locked issuer can never sign approve() on a future SAC');
  if (!a) return p('P9', 'unknown', 'no allowance evidence recorded', 'UNVERIFIABLE_SAC_ALLOWANCES');
  if (a.sacCreatedAfterLock) {
    const { lockLedger, deployLedger } = a.sacCreatedAfterLock;
    return p('P9', 'closed', `ceremony: issuer locked at ledger ${lockLedger} (lock tx meta), SAC instance created at ledger ${deployLedger} (deploy tx meta); the issuer could never authorize approve() on this SAC`);
  }
  if (a.maxEntryTTL === null || a.lockUpperBound === null) return p('P9', 'unknown', 'maxEntryTTL or issuer lastModified missing: cannot bound allowance lifetime', 'UNVERIFIABLE_SAC_ALLOWANCES');
  // Any approve(from = issuer) needed the issuer's signature, so it happened at or before lockUpperBound,
  // and its live_until is at most approveLedger + maxEntryTTL - 1.
  const latestPossibleExpiry = a.lockUpperBound + a.maxEntryTTL - 1;
  if (f.pinLedger > latestPossibleExpiry) return p('P9', 'closed', `issuer unable to sign since <= ledger ${a.lockUpperBound}; every allowance it ever granted expired by ledger ${latestPossibleExpiry} < pin ${f.pinLedger}`);
  // Events prove absence only if the scanned window covers every ledger where a still-live approve could have happened.
  const needFrom = Math.max(1, f.pinLedger - a.maxEntryTTL + 1);
  if (a.eventWindow && a.eventWindow.from <= needFrom && a.eventWindow.to >= Math.min(a.lockUpperBound, f.pinLedger)) {
    return p('P9', 'closed', `approve events scanned over ledgers ${a.eventWindow.from}..${a.eventWindow.to} (covers ${needFrom}..${a.lockUpperBound}); no live allowance from the issuer`);
  }
  const win = a.eventWindow ? `events scanned ${a.eventWindow.from}..${a.eventWindow.to}, need from ${needFrom}` : 'no event scan';
  return p('P9', 'unknown', `SAC allowances (temporary storage) cannot be enumerated; an allowance granted before the lock may live until ledger ${latestPossibleExpiry} (${win}; no live allowance found among spenders seen)`, 'UNVERIFIABLE_SAC_ALLOWANCES');
}
