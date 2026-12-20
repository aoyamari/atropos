import { createHash } from 'node:crypto';
import { classify } from './classify.js';
import { factsFromEvidence, type Evidence, type Target } from './evidence.js';
import type { Classification } from './types.js';

export const BUNDLE_SCHEMA = 'atropos.bundle/v1' as const;

/**
 * Evidence bundle. NOT a cryptographic proof: it is the raw ledger XDR Atropos saw, pinned to a
 * ledger, plus the verdict it derived. Anyone can re-derive the verdict offline from the XDR and
 * re-fetch the same keys online to check the RPCs did not lie.
 */
export interface Bundle {
  schema: typeof BUNDLE_SCHEMA;
  generator: { name: 'atropos'; version: string };
  network: { name: string; passphrase: string };
  target: Target & { input: string };
  pin: { ledger: number; rpcs: { url: string; latestLedger: number }[]; horizon: string };
  evidence: Evidence;
  result: Classification;
  notes: string[];
  digest: { alg: 'sha-256'; canonicalization: 'RFC8785-JCS'; over: 'bundle-without-digest'; value: string };
}

// ---------------------------------------------------------------- RFC 8785 (JCS)

/**
 * RFC 8785 JSON Canonicalization Scheme. Object keys sorted by UTF-16 code units, no whitespace,
 * strings and numbers serialized exactly as ECMAScript JSON.stringify does (which is what JCS
 * specifies). Rejects values JSON cannot represent losslessly.
 */
export function jcs(v: unknown): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'string':
      return JSON.stringify(v);
    case 'number':
      if (!Number.isFinite(v)) throw new TypeError('JCS: non-finite number');
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return `[${v.map((x) => jcs(x === undefined ? null : x)).join(',')}]`;
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort(cmpUtf16);
      return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`JCS: unsupported type ${typeof v}`);
  }
}

function cmpUtf16(a: string, b: string): number {
  // JS string comparison is already by UTF-16 code units.
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export function computeDigest(b: Omit<Bundle, 'digest'> | Bundle): string {
  const { digest: _d, ...rest } = b as Bundle;
  void _d;
  return sha256Hex(jcs(rest));
}

export function sealBundle(b: Omit<Bundle, 'digest'>): Bundle {
  return { ...b, digest: { alg: 'sha-256', canonicalization: 'RFC8785-JCS', over: 'bundle-without-digest', value: computeDigest(b) } };
}

export function deriveResult(b: Pick<Bundle, 'network' | 'pin' | 'target' | 'evidence'>): { result: Classification; integrityErrors: string[] } {
  const { input: _i, ...target } = b.target;
  void _i;
  const { facts, integrityErrors } = factsFromEvidence(b.network, b.pin.ledger, target as Target, b.evidence);
  return { result: classify(facts), integrityErrors };
}

export interface OfflineVerify {
  ok: boolean;
  digestOk: boolean;
  resultOk: boolean;
  schemaOk: boolean;
  integrityErrors: string[];
  recomputed: Classification;
  recomputedDigest: string;
}

/** Offline verification: schema, digest, evidence integrity, and recomputed verdict == recorded verdict. */
export function verifyBundleOffline(b: Bundle): OfflineVerify {
  const schemaOk = b.schema === BUNDLE_SCHEMA && b.digest?.alg === 'sha-256' && b.digest?.canonicalization === 'RFC8785-JCS';
  const recomputedDigest = computeDigest(b);
  const digestOk = recomputedDigest === b.digest?.value;
  const { result, integrityErrors } = deriveResult(b);
  const resultOk = jcs(result) === jcs(b.result);
  return { ok: schemaOk && digestOk && resultOk && integrityErrors.length === 0, digestOk, resultOk, schemaOk, integrityErrors, recomputed: result, recomputedDigest };
}
