/**
 * Atropos core types. Everything in @atropos/core is pure: no network, no clock,
 * no randomness. Same evidence in => same result out.
 */

export type Status = 'CAPPED' | 'MINTABLE' | 'UNKNOWN';

export const EXIT_CODES: Record<Status, number> = { CAPPED: 0, MINTABLE: 10, UNKNOWN: 20 };

export type ReasonCode =
  | 'ACTIVE_SIGNERS' // issuer (or a G admin) can still authorize at MED/HIGH with ed25519/signed-payload weight
  | 'PREAUTH_OR_HASHX_SIGNER' // authority reachable only by counting pre-auth-tx / hash(x) signers
  | 'SAC_ADMIN_ACCOUNT' // SAC Admin is a G account other than the issuer, and it can still sign
  | 'DELEGATED_CONTRACT' // SAC Admin is a contract (C...), or the target is a non-SAC contract: delegated issuance
  | 'NONEXISTENT_ADMIN_CONTRACT' // SAC Admin is a contract address with no instance on-ledger
  | 'NONEXISTENT_ADMIN_ACCOUNT' // SAC Admin is a G address with no account on-ledger (key holder can create it)
  | 'OPEN_ISSUER_OFFERS' // issuer has open sell offers of its own asset: anyone filling them mints supply
  | 'MERGED_ISSUER' // issuer account does not exist: whoever holds its key can re-create it and mint
  | 'ARCHIVED_OR_UNVERIFIABLE_SAC' // SAC instance archived, admin unreadable, or "never deployed" not proven
  | 'ISSUER_SAC_ALLOWANCES' // a live SAC allowance from the issuer: spender's transfer_from(issuer, ...) mints supply
  | 'UNVERIFIABLE_SAC_ALLOWANCES' // SAC allowances live in temporary storage and cannot be enumerated: absence not provable
  | 'EVIDENCE_INCOMPLETE'; // a required piece of evidence (e.g. full offer list) is missing or inconsistent

/** P0 is not a mint path: it is used only for evidence-integrity failures (never listed in `paths`). */
export type PathId = 'P0' | 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'P7' | 'P8' | 'P9';

export type PathState = 'closed' | 'open' | 'unknown' | 'n/a';

export const PATH_TITLES: Record<PathId, string> = {
  P1: 'classic issuer signing (master + ed25519 + signed-payload signers vs MED/HIGH)',
  P2: 'pre-auth-tx signers on issuer or G admin',
  P3: 'hash(x) signers on issuer or G admin',
  P4: 'SAC Admin account (instance storage Vec[Symbol("Admin")])',
  P5: 'SAC instance state (live / archived / never-deployed proof)',
  P6: 'open classic sell offers of the asset by its issuer',
  P7: 'merged / non-existent issuer (re-creatable by key holder)',
  P8: 'contract admin or non-SAC token contract (delegated issuance)',
  P9: 'SAC allowances granted by the issuer (transfer_from(spender, issuer, to) mints)',
  P0: 'evidence integrity',
};

export interface Thresholds {
  master: number;
  low: number;
  med: number;
  high: number;
}

export type SignerKind = 'ed25519' | 'preAuthTx' | 'hashX' | 'signedPayload';

export interface SignerFact {
  kind: SignerKind;
  key: string; // strkey (G / T / X / P)
  weight: number;
}

export interface AccountFacts {
  id: string;
  exists: boolean;
  thresholds: Thresholds; // zeros when !exists
  signers: SignerFact[]; // extra signers (master is thresholds.master)
  numSubEntries: number;
}

export type SacState =
  | 'live' // instance entry present, liveUntil >= pin ledger
  | 'archived' // instance entry present but liveUntil < pin ledger (incl. 0 = evicted to hot archive)
  | 'absent_proven' // no instance entry AND createStellarAssetContract simulates OK at the pinned ledger
  | 'absent_unproven'; // no instance entry and no proof that it was never deployed

/** Who the SAC admin is, decoded from instance storage. */
export type AdminRef =
  | { kind: 'account'; id: string }
  | { kind: 'contract'; id: string }
  | { kind: 'other'; id: string } // muxed / claimable balance / liquidity pool / unknown address type
  | { kind: 'missing' }; // instance readable but no Admin key

export interface ContractFacts {
  id: string;
  exists: boolean; // instance entry present (live or archived)
  isStellarAsset: boolean;
}

export interface Facts {
  network: string;
  pinLedger: number;
  target:
    | { kind: 'asset'; code: string; issuer: string; contractId: string }
    | { kind: 'contract'; contractId: string; asset?: { code: string; issuer: string } };
  /** Issuer account; undefined only when the target is a non-SAC contract. */
  issuer?: AccountFacts;
  sac?: { state: SacState; admin?: AdminRef };
  /** Evaluated SAC admin, when admin is a G account other than the issuer. */
  adminAccount?: AccountFacts;
  /** Evaluated SAC admin, when admin is a contract. */
  adminContract?: ContractFacts;
  /** Non-SAC contract target. */
  targetContract?: ContractFacts;
  offers: { complete: boolean; issuerSellingOfferIds: string[] };
  /**
   * SAC allowances with from = issuer (P9). Temporary storage: not enumerable. Absence is provable only
   * by time (issuer unable to sign since lockUpperBound, and every allowance expires within maxEntryTTL)
   * or by an event window covering every ledger where a still-live approve could have happened.
   */
  allowances?: {
    maxEntryTTL: number | null; // network state-archival setting, from the config ledger entry
    lockUpperBound: number | null; // issuer entry lastModifiedLedgerSeq: the issuer's signer set is unchanged since then
    eventWindow: { from: number; to: number } | null; // ledgers fully scanned for approve(from = issuer) events
    liveSpenders: { spender: string; amount: string; liveUntil: number }[]; // amount > 0 and liveUntil >= pin
    unreadSpenders: string[]; // seen in approve events but allowance entry missing from evidence
    /** Ceremony: tx meta shows the issuer locked at lockLedger and the SAC instance CREATED at deployLedger > lockLedger. */
    sacCreatedAfterLock?: { lockLedger: number; deployLedger: number };
  };
  /** Evidence-integrity problems found while turning evidence into facts. Non-empty => UNKNOWN. */
  evidenceErrors?: string[];
}

export interface PathResult {
  id: PathId;
  title: string;
  state: PathState;
  reason?: ReasonCode;
  detail: string;
}

export interface Reason {
  code: ReasonCode;
  path: PathId;
  detail: string;
}

export interface Classification {
  status: Status;
  integrity: { ok: boolean; errors: string[] };
  exitCode: number;
  reasons: Reason[];
  paths: PathResult[];
}
