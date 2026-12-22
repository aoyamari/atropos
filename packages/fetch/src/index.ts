/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC payloads */
import {
  accountKey,
  allowanceKey,
  APPROVE_TOPIC,
  stateArchivalConfigKey,
  decodeMaxEntryTTL,
  type AllowanceScanEvidence,
  type OffersEvidence,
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
  type TxEvidence,
  type TxRole,
  MAINNET_RPC_QUORUM,
  b0Naive,
  b1Strict,
  b2HorizonPlus,
  type BaselineVerdict,
} from '@atropos/core';
import { Account, Address, Asset, Networks, Operation, TransactionBuilder, xdr } from '@stellar/stellar-sdk/base';

export const VERSION = '0.1.0';

export interface NetworkConfig {
  name: 'mainnet' | 'testnet' | 'local';
  passphrase: string;
  rpcs: string[];
  horizon: string;
}

// Browser-safe: `process` does not exist in the web verifier.
const LOCAL_BASE = ((typeof process !== 'undefined' ? process.env?.ATROPOS_LOCAL_URL : undefined) ?? 'http://localhost:8000').replace(/\/$/, '');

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
  /** Cancel the whole check, including pending network requests and retry delays. */
  signal?: AbortSignal;
  retries?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
  /** Ceremony transactions to fetch with getTransaction and record in the bundle (issuer lock, SAC deploy). */
  ceremonyTxs?: { role: TxRole; hash: string }[];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

/** fetch with timeout + exponential backoff. Retries on network errors, 429, 5xx and RPC "retry later" errors. */
export async function withRetry<T>(what: string, fn: () => Promise<T>, o: FetchOptions = {}): Promise<T> {
  const retries = o.retries ?? 5;
  let last: unknown;
  for (let i = 0; i <= retries; i++) {
    o.signal?.throwIfAborted();
    try {
      const value = await fn();
      o.signal?.throwIfAborted();
      return value;
    } catch (e) {
      o.signal?.throwIfAborted();
      last = e;
      if ((e as any)?.fatal) throw e;
      if (i < retries) {
        o.log?.(`retry ${i + 1}/${retries} ${what}: ${(e as Error).message ?? e}`);
        await sleep(Math.min(8000, 500 * 2 ** i), o.signal);
      }
    }
  }
  throw new Error(`${what} failed after ${retries + 1} attempts: ${(last as Error)?.message ?? last}`);
}

async function httpJson(url: string, init: RequestInit | undefined, o: FetchOptions): Promise<{ status: number; body: any }> {
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 20000);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  const res = await fetch(url, { ...init, signal });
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
          if (!Array.isArray(r?.entries)) throw new Error('getLedgerEntries response lacks an entries array');
          const map = new Map<string, RawEntry>(r.entries.map((e: RawEntry) => [e.key, e]));
          return { url, latestLedger: Number(r.latestLedger), map };
        } catch (e) {
          o.signal?.throwIfAborted();
          o.log?.(`rpc ${url} unavailable: ${(e as Error).message}`);
          return null;
        }
      }),
    );
    const ok = answers.filter((a): a is NonNullable<typeof a> => a !== null);
    // Mainnet: no silent fallback to a single RPC. Every key needs at least MAINNET_RPC_QUORUM agreeing sources.
    const quorum = net.name === 'mainnet' ? MAINNET_RPC_QUORUM : 1;
    if (ok.length < quorum) {
      lastProblem = `only ${ok.length} of ${net.rpcs.length} RPCs answered getLedgerEntries; ${net.name} needs ${quorum}`;
      if (round === 2) break;
      o.log?.(`${lastProblem}; retrying (round ${round + 2}/3)`);
      await sleep(3000, o.signal);
      continue;
    }
    const entries: EntryEvidence[] = [];
    let agree = true;
    for (const k of keys) {
      // XDR, TTL and lastModified must all agree: lastModified is RPC metadata the verdict depends on (P6, P9).
      const sig = (a: (typeof ok)[number]) => {
        const e = a.map.get(k.key);
        return e ? `${e.xdr}|${e.liveUntilLedgerSeq ?? ''}|${e.lastModifiedLedgerSeq ?? ''}` : 'absent';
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
    if (round === 2) break;
    o.log?.(`${lastProblem}; retrying (round ${round + 2}/3)`);
    await sleep(6000, o.signal);
  }
  throw new Error(`${lastProblem} after 3 rounds; refusing to pin inconsistent or under-sourced evidence`);
}

/** Read-only simulation of createStellarAssetContract: succeeds only if no live or archived instance exists. */
export async function simulateSacDeploy(net: NetworkConfig, code: string, issuer: string, source: string, o: FetchOptions = {}): Promise<SimDeployEvidence[]> {
  const out: SimDeployEvidence[] = [];
  const tx = new TransactionBuilder(new Account(source, '0'), { fee: '100', networkPassphrase: net.passphrase })
    .addOperation(Operation.createStellarAssetContract({ asset: new Asset(code, issuer) }))
    .setTimeout(0)
    .build();
  const b64 = tx.toEnvelope().toXdr('base64');
  const bound = { network: net.passphrase, asset: `${code}:${issuer}`, envelopeXdr: b64 };
  for (const url of net.rpcs) {
    try {
      const r = await rpcCall(url, 'simulateTransaction', { transaction: b64 }, o);
      out.push({ op: 'createStellarAssetContract', rpc: url, latestLedger: Number(r.latestLedger), ok: !r.error, error: r.error ? String(r.error).split('\n')[0]!.slice(0, 200) : null, ...bound });
    } catch (e) {
      o.signal?.throwIfAborted();
      out.push({ op: 'createStellarAssetContract', rpc: url, latestLedger: 0, ok: false, error: `rpc: ${(e as Error).message}`.slice(0, 200), ...bound });
    }
  }
  return out;
}

/**
 * Horizon: list ALL offer ids of an account (any asset), then record Horizon's own view of the account
 * (last_modified_ledger, subentry_count) and its latest ledger, so the offline check can require that
 * Horizon saw the same account version RPC pinned. 404, a missing _embedded.records, a non-200 or a
 * pagination cap all leave complete=false (fail closed); never "empty and complete".
 */
export async function listOffers(net: NetworkConfig, account: string, o: FetchOptions = {}): Promise<OffersEvidence> {
  const source = `${net.horizon}/accounts/${account}/offers`;
  const accountView = async (): Promise<OffersEvidence['horizonAccount']> => {
    const acc = await withRetry('horizon account', () => httpJson(`${net.horizon}/accounts/${account}`, undefined, o), o);
    return acc.status === 200 && Number.isSafeInteger(acc.body?.last_modified_ledger) && Number.isSafeInteger(acc.body?.subentry_count) ? { lastModifiedLedger: acc.body.last_modified_ledger, subentryCount: acc.body.subentry_count } : null;
  };
  // Freshness is checked BEFORE and AFTER pagination: if the issuer account changed while we paged (any offer
  // create/delete modifies it), the pages may mix versions, so retry; if it keeps moving, record no Horizon view
  // (P6 then fails closed unless the RPC shortcut applies).
  let last: OffersEvidence = { source, complete: false, listedIds: [], horizonLedger: null, horizonAccount: null };
  for (let attempt = 0; attempt < 3; attempt++) {
    const ids: string[] = [];
    let complete = false;
    let before: OffersEvidence['horizonAccount'] = null;
    let after: OffersEvidence['horizonAccount'] = null;
    let horizonLedger: number | null = null;
    try {
      before = await accountView();
      let url: string | undefined = `${source}?limit=200&order=asc`;
      for (let page = 0; url && page < 50; page++) {
        const { status, body } = await withRetry(`horizon offers`, () => httpJson(url!, undefined, o), o);
        if (status !== 200) break; // includes 404: not proof of "no offers"
        const recs = body?._embedded?.records;
        if (!Array.isArray(recs)) break;
        for (const r of recs) ids.push(String(r.id));
        if (recs.length < 200) {
          complete = true;
          break;
        }
        url = body?._links?.next?.href;
      }
      after = await accountView();
      const root = await withRetry('horizon root', () => httpJson(`${net.horizon}/`, undefined, o), o);
      if (root.status === 200 && Number.isSafeInteger(root.body?.history_latest_ledger)) horizonLedger = root.body.history_latest_ledger;
    } catch (e) {
      o.signal?.throwIfAborted();
      o.log?.(`horizon offers: ${(e as Error).message}`);
    }
    const stable = before !== null && after !== null && before.lastModifiedLedger === after.lastModifiedLedger && before.subentryCount === after.subentryCount;
    last = { source, complete, listedIds: ids, horizonLedger, horizonAccount: stable ? after : null };
    if (stable || before === null || after === null || attempt === 2) return last;
    o.log?.(`horizon: issuer account changed during offer pagination (${before.lastModifiedLedger} -> ${after.lastModifiedLedger}); retrying (round ${attempt + 2}/3)`);
    await sleep(2000, o.signal);
  }
  return last;
}

/**
 * getEvents scan for approve(from = issuer) on the SAC over the RPC's whole retention window (or from
 * pin - maxEntryTTL + 1 if that is later). Used to DETECT live allowances; it can prove absence only if
 * the window reaches back far enough, which public RPC retention (~7 days) normally does not.
 */
/** stellar-rpc event cursors are "<TOID>-<index>" with TOID = ledger << 32 | tx << 12 | op. */
export function cursorToLedger(cursor: string): number | null {
  const m = /^(\d+)-\d+$/.exec(cursor);
  if (!m) return null;
  const l = Number(BigInt(m[1]!) >> 32n);
  return Number.isSafeInteger(l) ? l : null;
}

export async function scanApproveEvents(net: NetworkConfig, sac: string, issuer: string, maxEntryTTL: number | null, o: FetchOptions = {}): Promise<AllowanceScanEvidence | null> {
  const url = net.rpcs[0]!;
  try {
    const probe = await rpcCall(url, 'getLatestLedger', {}, o);
    const latest = Number(probe.sequence);
    // read retention start from an empty probe query
    const first = await rpcCall(url, 'getEvents', { startLedger: latest, filters: [], pagination: { limit: 1 } }, o);
    const oldest = Number(first.oldestLedger);
    // +64: retention keeps moving between this probe and the first query; starting slightly later only shortens the
    // recorded window (fail closed), while starting before retention is refused by the RPC.
    const startLedger = Math.max(oldest + 64, maxEntryTTL ? latest - maxEntryTTL + 1 : oldest + 64);
    const filter = { type: 'contract', contractIds: [sac], topics: [[APPROVE_TOPIC(), Address.fromString(issuer).toScVal().toXdr('base64'), '*', '*']] };
    const events: AllowanceScanEvidence['events'] = [];
    let cursor: string | undefined;
    // stellar-rpc scans a bounded ledger range per request (~10k ledgers) and returns a cursor even when it
    // found nothing: "fewer events than the limit" does NOT mean the window is done. Follow the cursor until
    // it passes the latest ledger; record only the range actually scanned.
    let scannedTo = startLedger - 1;
    let complete = false;
    for (let page = 0; page < 400; page++) {
      const params = cursor ? { filters: [filter], pagination: { limit: 200, cursor } } : { startLedger, endLedger: latest + 1, filters: [filter], pagination: { limit: 200 } };
      const r = await rpcCall(url, 'getEvents', params, o);
      for (const e of r.events ?? []) if (Number(e.ledger) <= latest) events.push({ ledger: Number(e.ledger), contractId: String(e.contractId), topic: e.topic, value: e.value });
      const next = typeof r.cursor === 'string' ? r.cursor : undefined;
      const cursorLedger = next ? cursorToLedger(next) : null;
      if (cursorLedger === null) break; // cannot tell how far the RPC scanned: incomplete
      const full = (r.events ?? []).length >= 200;
      // a full page stops mid-ledger; otherwise the RPC finished every ledger up to cursorLedger
      scannedTo = Math.max(scannedTo, Math.min(full ? cursorLedger - 1 : cursorLedger, latest));
      if (!full && cursorLedger >= latest) {
        complete = true;
        break;
      }
      if (next === cursor) break;
      cursor = next;
    }
    const endLedger = scannedTo;
    return { rpc: url, startLedger, endLedger, oldestLedger: oldest, complete, events };
  } catch (e) {
    o.signal?.throwIfAborted();
    o.log?.(`approve event scan failed: ${(e as Error).message}`);
    return null;
  }
}

/** getTransaction on each RPC until one returns SUCCESS; the raw XDR is recorded and re-checked offline. */
export async function getTxEvidence(net: NetworkConfig, role: TxRole, hash: string, o: FetchOptions = {}): Promise<TxEvidence> {
  const h = hash.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error(`${role}: tx hash must be 64 hex chars`);
  let last = '';
  for (const url of net.rpcs) {
    try {
      const r = await rpcCall(url, 'getTransaction', { hash: h }, o);
      if (r?.status === 'SUCCESS' && typeof r.envelopeXdr === 'string') {
        return { role, hash: h, ledger: Number(r.ledger), envelopeXdr: r.envelopeXdr, resultXdr: r.resultXdr, resultMetaXdr: r.resultMetaXdr, rpc: url };
      }
      last = `${url}: ${r?.status ?? 'no result'}${r?.oldestLedger ? ` (retention from ledger ${r.oldestLedger})` : ''}`;
    } catch (e) {
      o.signal?.throwIfAborted();
      last = `${url}: ${(e as Error).message}`;
    }
  }
  throw new Error(`${role} tx ${h.slice(0, 8)} not available as SUCCESS on any RPC (${last})`);
}

export interface HorizonOnlyView {
  account: { found: boolean; masterWeight: number | null; otherSigners: number; thresholds: { low: number; med: number; high: number } | null; flags: Record<string, boolean> | null };
  issuerSellOffers: number | null;
  b0: { verdict: BaselineVerdict; why: string };
  b1: { verdict: BaselineVerdict; why: string };
  b2: { verdict: BaselineVerdict; why: string };
}

/** What a Horizon-only checker sees for an issuer (B0 naive / B1 strict / B2 Horizon+). Read-only, for comparison. */
export async function horizonOnlyView(net: NetworkConfig, asset: { code: string; issuer: string }, o: FetchOptions = {}): Promise<HorizonOnlyView> {
  const acc = await withRetry('horizon account', () => httpJson(`${net.horizon}/accounts/${asset.issuer}`, undefined, o), o);
  const account = acc.status === 200 ? acc.body : null;
  let offers: any[] | null = null;
  if (account) {
    const r = await withRetry('horizon offers', () => httpJson(`${net.horizon}/accounts/${asset.issuer}/offers?limit=200`, undefined, o), o).catch(() => null);
    offers = r && r.status === 200 && Array.isArray(r.body?._embedded?.records) ? r.body._embedded.records : null;
  }
  o.signal?.throwIfAborted();
  const master = account ? (account.signers?.find((x: any) => x.key === asset.issuer)?.weight ?? 0) : null;
  const t = account?.thresholds;
  return {
    account: {
      found: !!account,
      masterWeight: master,
      otherSigners: account ? (account.signers ?? []).filter((x: any) => x.key !== asset.issuer && x.weight > 0).length : 0,
      thresholds: t ? { low: t.low_threshold, med: t.med_threshold, high: t.high_threshold } : null,
      flags: account?.flags ?? null,
    },
    issuerSellOffers: offers ? offers.filter((x) => x?.selling?.asset_code === asset.code && x?.selling?.asset_issuer === asset.issuer).length : null,
    b0: b0Naive(asset.issuer, account),
    b1: b1Strict(asset.issuer, account),
    b2: b2HorizonPlus(asset.issuer, account, offers, asset),
  };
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
  o.signal?.throwIfAborted();
  const parsed = parseTarget(input);
  // Record the canonical form, so target.input always names exactly the target the evidence is about.
  input = parsed.kind === 'asset' ? `${parsed.code}:${parsed.issuer}` : parsed.contractId;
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
      { key: stateArchivalConfigKey(), role: 'network_config' },
    ], o));
  } else {
    target = { kind: 'contract', contractId: parsed.contractId };
    track(await getEntries(net, [{ key: instanceKey(parsed.contractId), role: 'target_contract_instance' }], o));
    const tc = entries[0]!;
    if (tc.xdr) {
      const info = decodeInstance(tc.xdr);
      if (info.isStellarAsset && info.asset) {
        asset = info.asset;
        track(await getEntries(net, [{ key: accountKey(info.asset.issuer), role: 'issuer_account' }, { key: stateArchivalConfigKey(), role: 'network_config' }], o));
      }
    }
  }

  const sacEntry = entries.find((e) => e.role === 'sac_instance' || e.role === 'target_contract_instance');
  const sims: SimDeployEvidence[] = [];
  let offers: OffersEvidence = { source: '', complete: true, listedIds: [], horizonLedger: null, horizonAccount: null };
  let allowanceScan: AllowanceScanEvidence | null = null;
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
    // Offers (P6). Wait (briefly) for Horizon to reach the RPC observation so the two views can match.
    const issuerEntry = entries.find((e) => e.role === 'issuer_account');
    for (let i = 0; i < 6; i++) {
      offers = await listOffers(net, asset.issuer, o);
      if (!issuerEntry || (offers.horizonLedger !== null && offers.horizonLedger >= issuerEntry.observedAtLedger) || i === 5) break;
      o.log?.(`waiting for Horizon to reach ledger ${issuerEntry.observedAtLedger}; retrying (round ${i + 2}/6)`);
      await sleep(2000, o.signal);
    }
    if (offers.listedIds.length) {
      const r = await getEntries(net, offers.listedIds.slice(0, 200).map((id) => ({ key: offerKey(asset!.issuer, id), role: 'issuer_offer' as const })), o);
      track(r);
      if (offers.listedIds.length > 200) {
        offers.complete = false;
        notes.push(`issuer has ${offers.listedIds.length} offers; only first 200 fetched`);
      }
    }
    // Allowances (P9): scan approve(from = issuer) events and read each spender's allowance entry.
    if (sacEntry?.xdr) {
      const cfg = entries.find((e) => e.role === 'network_config');
      const maxTTL = cfg?.xdr ? decodeMaxEntryTTL(cfg.xdr) : null;
      allowanceScan = await scanApproveEvents(net, target.contractId, asset.issuer, maxTTL, o);
      const spenders = new Set<string>();
      for (const e of allowanceScan?.events ?? []) {
        try {
          const t = xdr.ScVal.fromXdr(e.topic[2]!, 'base64') as unknown as { type: string; address: unknown };
          if (t.type === 'scvAddress') spenders.add(Address.fromScAddress(t.address as never).toString());
        } catch {
          /* undecodable topic: left to the offline check */
        }
      }
      const cid = target.contractId;
      if (spenders.size) track(await getEntries(net, [...spenders].slice(0, 200).map((sp) => ({ key: allowanceKey(cid, asset!.issuer, sp), role: 'issuer_allowance' as const })), o));
    }
  }

  const evidence: Evidence = { entries, sacDeploySimulation: sims, offers, allowanceScan };
  if (o.ceremonyTxs?.length) {
    evidence.ceremonyTxs = [];
    for (const t of o.ceremonyTxs) evidence.ceremonyTxs.push(await getTxEvidence(net, t.role, t.hash, o));
    notes.push('Ceremony transactions (issuer lock / SAC deploy) are recorded as raw getTransaction XDR; their hashes, success and ledger-entry changes are re-checked offline.');
  }
  o.signal?.throwIfAborted();
  const pinLedger = Math.max(...entries.map((e) => e.observedAtLedger), ...sims.map((s) => s.latestLedger), allowanceScan?.endLedger ?? 0, ...(evidence.ceremonyTxs ?? []).map((t) => t.ledger));
  if (net.rpcs.length > 1 && entries.some((e) => e.sources.length < net.rpcs.length)) notes.push('not every RPC answered; evidence from a subset of RPCs');
  notes.push('Offer list comes from Horizon (no RPC method lists offers by account); each listed offer is backed by its ledger-entry XDR, and the list counts only if Horizon saw the same issuer-account version RPC pinned.');
  if (allowanceScan) notes.push(`SAC allowances are temporary storage and cannot be enumerated; approve(from = issuer) events were scanned over ledgers ${allowanceScan.startLedger}..${allowanceScan.endLedger} (RPC retention starts at ${allowanceScan.oldestLedger}).`);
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
