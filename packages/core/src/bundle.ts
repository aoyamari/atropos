import { sha256 } from '@noble/hashes/sha2.js';
import { classify } from './classify.js';
import { ENTRY_ROLES, TX_ROLES, factsFromEvidence, type Evidence, type Target } from './evidence.js';
import type { Classification } from './types.js';

/**
 * v2 (Day 3): adds P9 allowance evidence (network_config + issuer_allowance entries, allowanceScan),
 * Horizon freshness fields on offers, and the result.integrity block. v1 bundles are rejected: their
 * verdicts were computed without P9 and must be re-collected.
 */
export const BUNDLE_SCHEMA = 'atropos.bundle/v2' as const;

/** Offline network identity: a bundle's network name must match its passphrase. */
export const KNOWN_NETWORKS: Record<string, string> = {
  mainnet: 'Public Global Stellar Network ; September 2015',
  testnet: 'Test SDF Network ; September 2015',
  local: 'Standalone Network ; February 2017',
};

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

/** Throws on lone UTF-16 surrogates: RFC 8785 requires valid Unicode (I-JSON), which JSON.stringify would escape silently. */
function assertWellFormed(s: string): void {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) throw new TypeError('JCS: lone high surrogate');
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) throw new TypeError('JCS: lone low surrogate');
  }
}

/**
 * RFC 8785 JSON Canonicalization Scheme. Object keys sorted by UTF-16 code units, no whitespace,
 * strings and numbers serialized exactly as ECMAScript JSON.stringify does (which is what JCS
 * specifies). Rejects values JSON cannot represent losslessly and strings that are not valid Unicode.
 */
export function jcs(v: unknown): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'string':
      assertWellFormed(v);
      return JSON.stringify(v);
    case 'number':
      if (!Number.isFinite(v)) throw new TypeError('JCS: non-finite number');
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return `[${v.map((x) => jcs(x === undefined ? null : x)).join(',')}]`;
      const o = v as Record<string, unknown>;
      const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort(cmpUtf16);
      return `{${keys.map((k) => `${jcs(k)}:${jcs(o[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`JCS: unsupported type ${typeof v}`);
  }
}

function cmpUtf16(a: string, b: string): number {
  // JS string comparison is already by UTF-16 code units.
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Pure-JS SHA-256 (works in Node and in the browser verifier). */
export function sha256Hex(s: string): string {
  return Array.from(sha256(new TextEncoder().encode(s)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function computeDigest(b: Omit<Bundle, 'digest'> | Bundle): string {
  const { digest: _d, ...rest } = b as Bundle;
  void _d;
  return sha256Hex(jcs(rest));
}

export function sealBundle(b: Omit<Bundle, 'digest'>): Bundle {
  return { ...b, digest: { alg: 'sha-256', canonicalization: 'RFC8785-JCS', over: 'bundle-without-digest', value: computeDigest(b) } };
}

// ---------------------------------------------------------------- runtime schema validation

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isStr = (v: unknown): v is string => typeof v === 'string';
const isIntOrNull = (v: unknown) => v === null || isInt(v);

/** Structural + semantic checks that do not need the network. Returns a list of problems (empty = valid shape). */
export function validateBundle(b: unknown): string[] {
  const e: string[] = [];
  if (!isObj(b)) return ['bundle is not a JSON object'];
  if (b.schema !== BUNDLE_SCHEMA) e.push(`schema must be ${BUNDLE_SCHEMA} (got ${String(b.schema)})`);
  const g = b.generator;
  if (!isObj(g) || g.name !== 'atropos' || !isStr(g.version)) e.push('generator must be {name:"atropos", version}');
  const n = b.network;
  if (!isObj(n) || !isStr(n.name) || !isStr(n.passphrase)) e.push('network must be {name, passphrase}');
  else if (KNOWN_NETWORKS[n.name] !== n.passphrase) e.push(`network name "${n.name}" does not match its passphrase`);
  const t = b.target;
  if (!isObj(t) || !isStr(t.input) || (t.kind !== 'asset' && t.kind !== 'contract') || !isStr(t.contractId)) e.push('target must be {kind, input, contractId, ...}');
  else if (t.kind === 'asset' && (!isStr(t.code) || !isStr(t.issuer))) e.push('asset target needs code and issuer');
  const p = b.pin;
  if (!isObj(p) || !isInt(p.ledger) || !Array.isArray(p.rpcs) || !isStr(p.horizon)) e.push('pin must be {ledger, rpcs[], horizon}');
  const ev = b.evidence;
  if (!isObj(ev)) e.push('evidence missing');
  else {
    if (!Array.isArray(ev.entries)) e.push('evidence.entries must be an array');
    else
      ev.entries.forEach((x, i) => {
        if (!isObj(x) || !ENTRY_ROLES.includes(x.role as never) || !isStr(x.key) || !(x.xdr === null || isStr(x.xdr)) || !isIntOrNull(x.lastModifiedLedgerSeq) || !isIntOrNull(x.liveUntilLedgerSeq) || !isInt(x.observedAtLedger) || !Array.isArray(x.sources))
          e.push(`evidence.entries[${i}] malformed`);
      });
    if (!Array.isArray(ev.sacDeploySimulation) || !ev.sacDeploySimulation.every((s) => isObj(s) && s.op === 'createStellarAssetContract' && isInt(s.latestLedger) && typeof s.ok === 'boolean')) e.push('evidence.sacDeploySimulation malformed');
    const o = ev.offers;
    if (!isObj(o) || typeof o.complete !== 'boolean' || !Array.isArray(o.listedIds) || !o.listedIds.every(isStr) || !isIntOrNull(o.horizonLedger) || !(o.horizonAccount === null || (isObj(o.horizonAccount) && isInt(o.horizonAccount.lastModifiedLedger) && isInt(o.horizonAccount.subentryCount))))
      e.push('evidence.offers malformed');
    const s = ev.allowanceScan;
    if (!(s === null || (isObj(s) && isInt(s.startLedger) && isInt(s.endLedger) && isInt(s.oldestLedger) && typeof s.complete === 'boolean' && Array.isArray(s.events)))) e.push('evidence.allowanceScan malformed');
    const ct = ev.ceremonyTxs;
    if (ct !== undefined && !(Array.isArray(ct) && ct.every((x) => isObj(x) && TX_ROLES.includes(x.role as never) && isStr(x.hash) && /^[0-9a-f]{64}$/.test(x.hash) && isInt(x.ledger) && isStr(x.envelopeXdr) && isStr(x.resultXdr) && isStr(x.resultMetaXdr) && isStr(x.rpc))))
      e.push('evidence.ceremonyTxs malformed');
  }
  const r = b.result;
  if (!isObj(r) || !['CAPPED', 'MINTABLE', 'UNKNOWN'].includes(r.status as string) || !Array.isArray(r.paths) || !Array.isArray(r.reasons) || !isObj(r.integrity)) e.push('result malformed');
  if (!Array.isArray(b.notes)) e.push('notes must be an array');
  const d = b.digest;
  if (!isObj(d) || d.alg !== 'sha-256' || d.canonicalization !== 'RFC8785-JCS' || d.over !== 'bundle-without-digest' || !isStr(d.value) || !/^[0-9a-f]{64}$/.test(d.value)) e.push('digest must be {alg:"sha-256", canonicalization:"RFC8785-JCS", over:"bundle-without-digest", value: 64 hex}');
  return e;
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
  schemaErrors: string[];
  integrityErrors: string[];
  recomputed: Classification | null;
  recomputedDigest: string | null;
}

/** Offline verification: schema, digest, evidence integrity, and recomputed verdict == recorded verdict. */
export function verifyBundleOffline(input: unknown): OfflineVerify {
  const schemaErrors = validateBundle(input);
  if (schemaErrors.length) return { ok: false, digestOk: false, resultOk: false, schemaOk: false, schemaErrors, integrityErrors: [], recomputed: null, recomputedDigest: null };
  const b = input as Bundle;
  let recomputedDigest: string | null = null;
  try {
    recomputedDigest = computeDigest(b);
  } catch (err) {
    schemaErrors.push(`not canonicalizable: ${(err as Error).message}`);
  }
  const digestOk = recomputedDigest !== null && recomputedDigest === b.digest.value;
  let result: Classification | null = null;
  let integrityErrors: string[];
  try {
    ({ result, integrityErrors } = deriveResult(b));
  } catch (err) {
    integrityErrors = [`evidence could not be decoded: ${(err as Error).message}`];
  }
  const resultOk = result !== null && jcs(result) === jcs(b.result);
  const schemaOk = schemaErrors.length === 0;
  return { ok: schemaOk && digestOk && resultOk && integrityErrors.length === 0, digestOk, resultOk, schemaOk, schemaErrors, integrityErrors, recomputed: result, recomputedDigest };
}
