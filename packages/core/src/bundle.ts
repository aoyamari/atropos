import { sha256 } from '@noble/hashes/sha2.js';
import { classify } from './classify.js';
import { StrKey } from '@stellar/stellar-sdk/base';
import { ENTRY_ROLES, TX_ROLES, factsFromEvidence, validSimulationOutcome, type Evidence, type Target } from './evidence.js';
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

// ---------------------------------------------------------------- duplicate keys (before JSON.parse)

/**
 * JSON.parse silently keeps the LAST of two equal property names, so a bundle could show one value to a reader
 * (or another parser) and verify with another. Scan the raw text and list every duplicated property name with
 * its JSON path. Also reports text that is not structurally JSON (the caller still runs JSON.parse for detail).
 */
export function findDuplicateJsonKeys(text: string): string[] {
  const dups: string[] = [];
  type Frame = { kind: 'obj'; keys: Set<string>; path: string; expectKey: boolean; lastKey: string } | { kind: 'arr'; path: string; index: number };
  const stack: Frame[] = [];
  let i = 0;
  const n = text.length;
  const childPath = () => {
    const top = stack[stack.length - 1];
    if (!top) return '$';
    return top.kind === 'obj' ? `${top.path}.${top.lastKey}` : `${top.path}[${top.index}]`;
  };
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const raw = text.slice(i, j + 1);
      i = j + 1;
      const top = stack[stack.length - 1];
      if (top?.kind === 'obj' && top.expectKey) {
        let key: string;
        try {
          key = JSON.parse(raw) as string;
        } catch {
          return [...dups, 'malformed string'];
        }
        if (top.keys.has(key)) dups.push(`${top.path}.${key}`);
        top.keys.add(key);
        top.lastKey = key;
        top.expectKey = false;
      }
      continue;
    }
    if (ch === '{') stack.push({ kind: 'obj', keys: new Set(), path: childPath(), expectKey: true, lastKey: '' });
    else if (ch === '[') stack.push({ kind: 'arr', path: childPath(), index: 0 });
    else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.kind === 'obj') top.expectKey = true;
      else if (top?.kind === 'arr') top.index++;
    }
    i++;
  }
  return dups;
}

/** Parse bundle text safely: duplicate property names and invalid JSON are reported, never thrown. */
export function parseBundleText(text: string): { value: unknown; errors: string[] } {
  const dups = findDuplicateJsonKeys(text);
  if (dups.length) return { value: undefined, errors: dups.map((d) => `duplicate JSON property name ${d}`) };
  try {
    return { value: JSON.parse(text) as unknown, errors: [] };
  } catch (e) {
    return { value: undefined, errors: [`not valid JSON: ${(e as Error).message}`] };
  }
}

// ---------------------------------------------------------------- runtime schema validation

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isStr = (v: unknown): v is string => typeof v === 'string';
const isIntOrNull = (v: unknown) => v === null || isInt(v);
const isStrOrNull = (v: unknown) => v === null || isStr(v);
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const ASSET_CODE = /^[A-Za-z0-9]{1,12}$/;

/** Exact key set: every required key present, nothing unknown. */
function keysExactly(o: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const ks = Object.keys(o);
  return required.every((k) => k in o) && ks.every((k) => required.includes(k) || optional.includes(k));
}

/**
 * The canonical input string of a target: CODE:ISSUER for an asset, the contract id for a contract. `target.input`
 * is what a human reads first, so it must name exactly the asset the evidence is about.
 */
export function canonicalTargetInput(t: { kind: string; code?: unknown; issuer?: unknown; contractId?: unknown }): string | null {
  if (t.kind === 'asset' && isStr(t.code) && isStr(t.issuer)) return `${t.code}:${t.issuer}`;
  if (t.kind === 'contract' && isStr(t.contractId)) return t.contractId;
  return null;
}

/** Structural + semantic checks that do not need the network. Returns a list of problems (empty = valid shape). */
export function validateBundle(b: unknown): string[] {
  const e: string[] = [];
  if (!isObj(b)) return ['bundle is not a JSON object'];
  if (!keysExactly(b, ['schema', 'generator', 'network', 'target', 'pin', 'evidence', 'result', 'notes', 'digest'])) e.push('bundle has missing or unknown top-level properties');
  if (b.schema !== BUNDLE_SCHEMA) e.push(`schema must be ${BUNDLE_SCHEMA} (got ${String(b.schema)})`);
  const g = b.generator;
  if (!isObj(g) || !keysExactly(g, ['name', 'version']) || g.name !== 'atropos' || !isStr(g.version)) e.push('generator must be {name:"atropos", version}');
  const n = b.network;
  if (!isObj(n) || !keysExactly(n, ['name', 'passphrase']) || !isStr(n.name) || !isStr(n.passphrase)) e.push('network must be {name, passphrase}');
  else if (KNOWN_NETWORKS[n.name] !== n.passphrase) e.push(`network name "${n.name}" does not match its passphrase`);
  const t = b.target;
  if (!isObj(t) || !isStr(t.input) || (t.kind !== 'asset' && t.kind !== 'contract') || !isStr(t.contractId) || !StrKey.isValidContract(t.contractId)) e.push('target must be {kind, input, contractId (C...), ...}');
  else if (t.kind === 'asset' && (!keysExactly(t, ['kind', 'input', 'code', 'issuer', 'contractId']) || !isStr(t.code) || !ASSET_CODE.test(t.code) || !isStr(t.issuer) || !StrKey.isValidEd25519PublicKey(t.issuer))) e.push('asset target needs exactly {kind, input, code (1-12 alphanumeric), issuer (G...), contractId}');
  else if (t.kind === 'contract' && !keysExactly(t, ['kind', 'input', 'contractId'])) e.push('contract target needs exactly {kind, input, contractId}');
  else if (t.input !== canonicalTargetInput(t as never)) e.push(`target.input "${String(t.input).slice(0, 80)}" does not name the target the evidence is about (${canonicalTargetInput(t as never)})`);
  const p = b.pin;
  if (!isObj(p) || !keysExactly(p, ['ledger', 'rpcs', 'horizon']) || !isInt(p.ledger) || !isStr(p.horizon) || !Array.isArray(p.rpcs) || p.rpcs.length === 0 || !p.rpcs.every((r) => isObj(r) && keysExactly(r, ['url', 'latestLedger']) && isStr(r.url) && isInt(r.latestLedger)))
    e.push('pin must be {ledger, rpcs: [{url, latestLedger}] (non-empty), horizon}');
  const ev = b.evidence;
  if (!isObj(ev)) e.push('evidence missing');
  else {
    if (!keysExactly(ev, ['entries', 'sacDeploySimulation', 'offers', 'allowanceScan'], ['ceremonyTxs'])) e.push('evidence has missing or unknown properties');
    if (!Array.isArray(ev.entries)) e.push('evidence.entries must be an array');
    else
      ev.entries.forEach((x, i) => {
        if (!isObj(x) || !keysExactly(x, ['role', 'key', 'xdr', 'lastModifiedLedgerSeq', 'liveUntilLedgerSeq', 'observedAtLedger', 'sources']) || !ENTRY_ROLES.includes(x.role as never) || !isStr(x.key) || !isStrOrNull(x.xdr) || !isIntOrNull(x.lastModifiedLedgerSeq) || !isIntOrNull(x.liveUntilLedgerSeq) || !isInt(x.observedAtLedger) || !isStrArr(x.sources) || x.sources.length === 0)
          e.push(`evidence.entries[${i}] malformed`);
      });
    if (!Array.isArray(ev.sacDeploySimulation) || !ev.sacDeploySimulation.every((s) => isObj(s) && keysExactly(s, ['op', 'rpc', 'latestLedger', 'ok', 'error', 'network', 'asset', 'envelopeXdr']) && s.op === 'createStellarAssetContract' && isStr(s.rpc) && isInt(s.latestLedger) && validSimulationOutcome(s.ok, s.error) && isStr(s.network) && isStr(s.asset) && isStr(s.envelopeXdr)))
      e.push('evidence.sacDeploySimulation malformed (success requires null error; failure requires a non-empty error)');
    const o = ev.offers;
    if (!isObj(o) || !keysExactly(o, ['source', 'complete', 'listedIds', 'horizonLedger', 'horizonAccount']) || !isStr(o.source) || typeof o.complete !== 'boolean' || !isStrArr(o.listedIds) || !isIntOrNull(o.horizonLedger) || !(o.horizonAccount === null || (isObj(o.horizonAccount) && keysExactly(o.horizonAccount, ['lastModifiedLedger', 'subentryCount']) && isInt(o.horizonAccount.lastModifiedLedger) && isInt(o.horizonAccount.subentryCount))))
      e.push('evidence.offers malformed');
    const s = ev.allowanceScan;
    if (!(s === null || (isObj(s) && keysExactly(s, ['rpc', 'startLedger', 'endLedger', 'oldestLedger', 'complete', 'events']) && isStr(s.rpc) && isInt(s.startLedger) && isInt(s.endLedger) && isInt(s.oldestLedger) && typeof s.complete === 'boolean' && Array.isArray(s.events) && s.events.every((x) => isObj(x) && keysExactly(x, ['ledger', 'contractId', 'topic', 'value']) && isInt(x.ledger) && isStr(x.contractId) && isStrArr(x.topic) && isStr(x.value))))) e.push('evidence.allowanceScan malformed');
    const ct = ev.ceremonyTxs;
    if (ct !== undefined && !(Array.isArray(ct) && ct.every((x) => isObj(x) && keysExactly(x, ['role', 'hash', 'ledger', 'envelopeXdr', 'resultXdr', 'resultMetaXdr', 'rpc']) && TX_ROLES.includes(x.role as never) && isStr(x.hash) && /^[0-9a-f]{64}$/.test(x.hash) && isInt(x.ledger) && isStr(x.envelopeXdr) && isStr(x.resultXdr) && isStr(x.resultMetaXdr) && isStr(x.rpc))))
      e.push('evidence.ceremonyTxs malformed');
  }
  const r = b.result;
  if (!isObj(r) || !keysExactly(r, ['status', 'integrity', 'exitCode', 'reasons', 'paths']) || !['CAPPED', 'MINTABLE', 'UNKNOWN'].includes(r.status as string) || !isInt(r.exitCode) || !Array.isArray(r.paths) || !Array.isArray(r.reasons) || !isObj(r.integrity)) e.push('result malformed');
  if (!isStrArr(b.notes)) e.push('notes must be an array of strings');
  const d = b.digest;
  if (!isObj(d) || !keysExactly(d, ['alg', 'canonicalization', 'over', 'value']) || d.alg !== 'sha-256' || d.canonicalization !== 'RFC8785-JCS' || d.over !== 'bundle-without-digest' || !isStr(d.value) || !/^[0-9a-f]{64}$/.test(d.value)) e.push('digest must be {alg:"sha-256", canonicalization:"RFC8785-JCS", over:"bundle-without-digest", value: 64 hex}');
  return e;
}

export function deriveResult(b: Pick<Bundle, 'network' | 'pin' | 'target' | 'evidence'>): { result: Classification; integrityErrors: string[] } {
  const { input: _i, ...target } = b.target;
  void _i;
  const { facts, integrityErrors } = factsFromEvidence(b.network, b.pin.ledger, target as Target, b.evidence, b.pin.rpcs.map((r) => r.url));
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

const failed = (schemaErrors: string[]): OfflineVerify => ({ ok: false, digestOk: false, resultOk: false, schemaOk: false, schemaErrors, integrityErrors: [], recomputed: null, recomputedDigest: null });

/**
 * Offline verification: schema, digest, evidence integrity, and recomputed verdict == recorded verdict.
 * Never throws: anything that cannot be canonicalized, decoded or compared makes the bundle invalid.
 */
export function verifyBundleOffline(input: unknown): OfflineVerify {
  try {
    const schemaErrors = validateBundle(input);
    if (schemaErrors.length) return failed(schemaErrors);
    const b = input as Bundle;
    let recomputedDigest: string | null = null;
    try {
      recomputedDigest = computeDigest(b);
    } catch (err) {
      return failed([`not canonicalizable (RFC 8785): ${(err as Error).message}`]);
    }
    const digestOk = recomputedDigest === b.digest.value;
    let result: Classification | null = null;
    let integrityErrors: string[];
    try {
      ({ result, integrityErrors } = deriveResult(b));
    } catch (err) {
      integrityErrors = [`evidence could not be decoded: ${(err as Error).message}`];
    }
    let resultOk = false;
    try {
      resultOk = result !== null && jcs(result) === jcs(b.result);
    } catch {
      resultOk = false;
    }
    return { ok: digestOk && resultOk && integrityErrors.length === 0, digestOk, resultOk, schemaOk: true, schemaErrors: [], integrityErrors, recomputed: result, recomputedDigest };
  } catch (err) {
    return failed([`verification failed: ${(err as Error).message}`]);
  }
}

/** Verify bundle TEXT: duplicate property names and invalid JSON fail before parsing; never throws. */
export function verifyBundleText(text: string): OfflineVerify & { value: unknown } {
  const parsed = parseBundleText(text);
  if (parsed.errors.length) return { ...failed(parsed.errors), value: undefined };
  return { ...verifyBundleOffline(parsed.value), value: parsed.value };
}
