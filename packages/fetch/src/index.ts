/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC payloads */
import {
  accountKey,
  BUNDLE_SCHEMA,
  decodeInstance,
  deriveResult,
  instanceKey,
  offerKey,
  sacContractId,
  sealBundle,
  type Bundle,
  type EntryEvidence,
  type Evidence,
  type SimDeployEvidence,
  type Target,
} from '@atropos/core';
import { Account, Asset, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk/base';

export const VERSION = '0.1.0';

export interface NetworkConfig {
  name: 'mainnet' | 'testnet' | 'local';
  passphrase: string;
  rpcs: string[];
  horizon: string;
}

const LOCAL_BASE = (process.env.ATROPOS_LOCAL_URL ?? 'http://localhost:8000').replace(/\/$/, '');

export const NETWORKS: Record<'mainnet' | 'testnet' | 'local', NetworkConfig> = {
  mainnet: { name: 'mainnet', passphrase: Networks.PUBLIC, rpcs: ['https://mainnet.sorobanrpc.com', 'https://rpc.lightsail.network'], horizon: 'https://horizon.stellar.org' },
  testnet: { name: 'testnet', passphrase: Networks.TESTNET, rpcs: ['https://soroban-testnet.stellar.org'], horizon: 'https://horizon-testnet.stellar.org' },
  // stellar/quickstart --local (override base URL with ATROPOS_LOCAL_URL)
  local: { name: 'local', passphrase: Networks.STANDALONE, rpcs: [`${LOCAL_BASE}/rpc`], horizon: LOCAL_BASE },
};

export function networkByName(name: string): NetworkConfig {
  if (name === 'mainnet' || name === 'testnet' || name === 'local') return NETWORKS[name];
  throw new Error(`unknown network ${name} (mainnet | testnet | local)`);
}

export interface FetchOptions {
  retries?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch with timeout + exponential backoff. Retries on network errors, 429, 5xx and RPC "retry later" errors. */
export async function withRetry<T>(what: string, fn: () => Promise<T>, o: FetchOptions = {}): Promise<T> {
  const retries = o.retries ?? 5;
  let last: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if ((e as any)?.fatal) throw e;
      if (i < retries) {
        o.log?.(`retry ${i + 1}/${retries} ${what}: ${(e as Error).message ?? e}`);
        await sleep(Math.min(8000, 500 * 2 ** i));
      }
    }
  }
  throw new Error(`${what} failed after ${retries + 1} attempts: ${(last as Error)?.message ?? last}`);
}

async function httpJson(url: string, init: RequestInit | undefined, o: FetchOptions): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(o.timeoutMs ?? 20000) });
  if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status} from ${url}`);
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

export async function rpcCall(url: string, method: string, params: unknown, o: FetchOptions = {}): Promise<any> {
  return withRetry(`${method}@${url}`, async () => {
    const { status, body } = await httpJson(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }, o);
    if (status !== 200 || !body) throw new Error(`HTTP ${status}`);
    if (body.error) {
      const msg = `${body.error.code}: ${body.error.message}`;
      // -32004 "queue full; retry later" and similar are transient
      if (/retry|busy|full|timeout|unavailable/i.test(body.error.message ?? '')) throw new Error(msg);
      throw Object.assign(new Error(msg), { fatal: true });
    }
    return body.result;
  }, o);
}

interface RawEntry {
  key: string;
  xdr: string;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
}

/**
 * getLedgerEntries on every configured RPC; per key, results must be byte-identical across all RPCs
 * that answered (re-queried up to 3 rounds to absorb ledger drift). Disagreement => throws.
 */
export async function getEntries(net: NetworkConfig, keys: { key: string; role: EntryEvidence['role'] }[], o: FetchOptions = {}): Promise<{ entries: EntryEvidence[]; ledgers: { url: string; latestLedger: number }[] }> {
  if (keys.length === 0) return { entries: [], ledgers: [] };
  let lastProblem = '';
  for (let round = 0; round < 3; round++) {
    const answers = await Promise.all(
      net.rpcs.map(async (url) => {
        try {
          const r = await rpcCall(url, 'getLedgerEntries', { keys: keys.map((k) => k.key) }, o);
          const map = new Map<string, RawEntry>((r.entries ?? []).map((e: RawEntry) => [e.key, e]));
          return { url, latestLedger: Number(r.latestLedger), map };
        } catch (e) {
          o.log?.(`rpc ${url} unavailable: ${(e as Error).message}`);
          return null;
        }
      }),
    );
    const ok = answers.filter((a): a is NonNullable<typeof a> => a !== null);
    if (ok.length === 0) throw new Error('no RPC answered getLedgerEntries');
    const entries: EntryEvidence[] = [];
    let agree = true;
    for (const k of keys) {
      const sig = (a: (typeof ok)[number]) => {
        const e = a.map.get(k.key);
        return e ? `${e.xdr}|${e.liveUntilLedgerSeq ?? ''}` : 'absent';
      };
      const first = sig(ok[0]!);
      if (!ok.every((a) => sig(a) === first)) {
        agree = false;
        lastProblem = `RPCs disagree on ${k.role}`;
        break;
      }
      const e = ok[0]!.map.get(k.key);
      entries.push({
        role: k.role,
        key: k.key,
        xdr: e ? e.xdr : null,
        lastModifiedLedgerSeq: e?.lastModifiedLedgerSeq ?? null,
        liveUntilLedgerSeq: e ? (e.liveUntilLedgerSeq ?? null) : null,
        observedAtLedger: Math.max(...ok.map((a) => a.latestLedger)),
        sources: ok.map((a) => a.url),
      });
    }
    if (agree) return { entries, ledgers: ok.map((a) => ({ url: a.url, latestLedger: a.latestLedger })) };
    o.log?.(`${lastProblem}; re-querying (round ${round + 2}/3)`);
    await sleep(6000);
  }
  throw new Error(`${lastProblem} after 3 rounds; refusing to pin inconsistent evidence`);
}

/** Read-only simulation of createStellarAssetContract: succeeds only if no live or archived instance exists. */
export async function simulateSacDeploy(net: NetworkConfig, code: string, issuer: string, source: string, o: FetchOptions = {}): Promise<SimDeployEvidence[]> {
  const out: SimDeployEvidence[] = [];
  const tx = new TransactionBuilder(new Account(source, '0'), { fee: '100', networkPassphrase: net.passphrase })
    .addOperation(Operation.createStellarAssetContract({ asset: new Asset(code, issuer) }))
    .setTimeout(0)
    .build();
  const b64 = tx.toEnvelope().toXdr('base64');
  for (const url of net.rpcs) {
    try {
      const r = await rpcCall(url, 'simulateTransaction', { transaction: b64 }, o);
      out.push({ op: 'createStellarAssetContract', rpc: url, latestLedger: Number(r.latestLedger), ok: !r.error, error: r.error ? String(r.error).split('\n')[0]!.slice(0, 200) : null });
    } catch (e) {
      out.push({ op: 'createStellarAssetContract', rpc: url, latestLedger: 0, ok: false, error: `rpc: ${(e as Error).message}`.slice(0, 200) });
    }
  }
  return out;
}

/** Horizon: list ALL offer ids of an account (any asset). complete=false on any error. */
export async function listOffers(net: NetworkConfig, account: string, o: FetchOptions = {}): Promise<{ ids: string[]; complete: boolean; source: string }> {
  const source = `${net.horizon}/accounts/${account}/offers`;
  const ids: string[] = [];
  let url: string | undefined = `${source}?limit=200&order=asc`;
  try {
    for (let page = 0; url && page < 50; page++) {
      const { status, body } = await withRetry(`horizon offers`, () => httpJson(url!, undefined, o), o);
      if (status === 404) return { ids: [], complete: true, source };
      if (status !== 200) return { ids, complete: false, source };
      const recs: any[] = body?._embedded?.records ?? [];
      for (const r of recs) ids.push(String(r.id));
      if (recs.length < 200) return { ids, complete: true, source };
      url = body?._links?.next?.href;
    }
  } catch (e) {
    o.log?.(`horizon offers: ${(e as Error).message}`);
  }
  return { ids, complete: false, source };
}

export type ParsedTarget = { kind: 'asset'; code: string; issuer: string } | { kind: 'contract'; contractId: string };

export function parseTarget(input: string): ParsedTarget {
  const s = input.trim();
  if (/^C[A-Z2-7]{55}$/.test(s)) return { kind: 'contract', contractId: s };
  const m = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/.exec(s);
  if (m) return { kind: 'asset', code: m[1]!, issuer: m[2]! };
  throw new Error(`target must be CODE:ISSUER (G...) or a contract id (C...), got "${input}"`);
}

/** Collect all evidence for a target, pin it, classify it, and seal it into a bundle. Read-only. */
export async function collectBundle(input: string, net: NetworkConfig, o: FetchOptions = {}): Promise<Bundle> {
  const parsed = parseTarget(input);
  const entries: EntryEvidence[] = [];
  const ledgers = new Map<string, number>();
  const notes: string[] = [];
  const track = (r: { entries: EntryEvidence[]; ledgers: { url: string; latestLedger: number }[] }) => {
    entries.push(...r.entries);
    for (const l of r.ledgers) ledgers.set(l.url, Math.max(ledgers.get(l.url) ?? 0, l.latestLedger));
  };

  let target: Target;
  let asset: { code: string; issuer: string } | undefined;
  if (parsed.kind === 'asset') {
    const contractId = sacContractId(parsed.code, parsed.issuer, net.passphrase);
    target = { kind: 'asset', code: parsed.code, issuer: parsed.issuer, contractId };
    asset = parsed;
    track(await getEntries(net, [
      { key: accountKey(parsed.issuer), role: 'issuer_account' },
      { key: instanceKey(contractId), role: 'sac_instance' },
    ], o));
  } else {
    target = { kind: 'contract', contractId: parsed.contractId };
    track(await getEntries(net, [{ key: instanceKey(parsed.contractId), role: 'target_contract_instance' }], o));
    const tc = entries[0]!;
    if (tc.xdr) {
      const info = decodeInstance(tc.xdr);
      if (info.isStellarAsset && info.asset) {
        asset = info.asset;
        track(await getEntries(net, [{ key: accountKey(info.asset.issuer), role: 'issuer_account' }], o));
      }
    }
  }

  const sacEntry = entries.find((e) => e.role === 'sac_instance' || e.role === 'target_contract_instance');
  const sims: SimDeployEvidence[] = [];
  const offers = { source: '', complete: true, listedIds: [] as string[] };
  if (asset) {
    // SAC admin
    if (sacEntry?.xdr) {
      const info = decodeInstance(sacEntry.xdr);
      if (info.admin.kind === 'account' && info.admin.id !== asset.issuer) track(await getEntries(net, [{ key: accountKey(info.admin.id), role: 'admin_account' }], o));
      if (info.admin.kind === 'contract') track(await getEntries(net, [{ key: instanceKey(info.admin.id), role: 'admin_contract_instance' }], o));
    } else if (parsed.kind === 'asset') {
      // Source account is irrelevant to the result (simulation only); the issuer is used as a stable choice.
      sims.push(...(await simulateSacDeploy(net, asset.code, asset.issuer, asset.issuer, o)));
    }
    // Offers
    const lo = await listOffers(net, asset.issuer, o);
    offers.source = lo.source;
    offers.complete = lo.complete;
    offers.listedIds = lo.ids;
    if (lo.ids.length) {
      const r = await getEntries(net, lo.ids.slice(0, 200).map((id) => ({ key: offerKey(asset!.issuer, id), role: 'issuer_offer' as const })), o);
      track(r);
      if (lo.ids.length > 200) {
        offers.complete = false;
        notes.push(`issuer has ${lo.ids.length} offers; only first 200 fetched`);
      }
    }
  }

  const evidence: Evidence = { entries, sacDeploySimulation: sims, offers };
  const pinLedger = Math.max(...entries.map((e) => e.observedAtLedger), ...sims.map((s) => s.latestLedger));
  if (net.rpcs.length > 1 && entries.some((e) => e.sources.length < net.rpcs.length)) notes.push('not every RPC answered; evidence from a subset of RPCs');
  notes.push('Offer list comes from Horizon (no RPC method lists offers by account); each listed offer is backed by its ledger-entry XDR.');
  if (sims.length) notes.push('"never deployed" for the SAC rests on createStellarAssetContract simulation results recorded at the given ledgers (re-check with verify --online).');
  const base = {
    schema: BUNDLE_SCHEMA,
    generator: { name: 'atropos' as const, version: VERSION },
    network: { name: net.name, passphrase: net.passphrase },
    target: { ...target, input },
    pin: { ledger: pinLedger, rpcs: [...ledgers].map(([url, latestLedger]) => ({ url, latestLedger })), horizon: net.horizon },
    evidence,
  };
  const { result, integrityErrors } = deriveResult(base);
  if (integrityErrors.length) throw new Error(`internal: evidence integrity errors: ${integrityErrors.join('; ')}`);
  return sealBundle({ ...base, result, notes });
}
