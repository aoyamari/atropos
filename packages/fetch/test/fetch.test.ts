import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { computeDigest, verifyBundleOffline, type Bundle } from '@atropos/core';
import { cursorToLedger, getEntries, listOffers, parseTarget, scanApproveEvents, type NetworkConfig } from '../src/index.js';

const NET: NetworkConfig = { name: 'mainnet', passphrase: 'x', rpcs: ['https://a.example', 'https://b.example'], horizon: 'https://h.example' };
const KEY = 'AAAAAA==';

function mockRpc(byUrl: Record<string, (n: number) => unknown>) {
  const calls: Record<string, number> = {};
  vi.stubGlobal('fetch', async (url: string) => {
    calls[url] = (calls[url] ?? 0) + 1;
    const body = byUrl[url]!(calls[url]!);
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: body }), { status: 200 });
  });
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

describe('parseTarget', () => {
  it('accepts CODE:ISSUER and C...', () => {
    expect(parseTarget('BLND:GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY')).toEqual({ kind: 'asset', code: 'BLND', issuer: 'GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY' });
    expect(parseTarget('CD25MNVTZDL4Y3XBCPCJXGXATV5WUHHOWMYFF4YBEGU5FCPGMYTVG5JY').kind).toBe('contract');
  });
  it('rejects junk', () => {
    expect(() => parseTarget('XLM')).toThrow();
    expect(() => parseTarget('TOOLONGCODE123:GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY')).toThrow();
  });
});

describe('getEntries (multi-RPC pinning, mocked)', () => {
  it('records both RPCs when they agree, pinned to the highest latestLedger', async () => {
    mockRpc({
      'https://a.example': () => ({ latestLedger: 100, entries: [{ key: KEY, xdr: 'X', lastModifiedLedgerSeq: 5, liveUntilLedgerSeq: 900 }] }),
      'https://b.example': () => ({ latestLedger: 101, entries: [{ key: KEY, xdr: 'X', lastModifiedLedgerSeq: 5, liveUntilLedgerSeq: 900 }] }),
    });
    const r = await getEntries(NET, [{ key: KEY, role: 'issuer_account' }], { retries: 0 });
    expect(r.entries[0]).toMatchObject({ xdr: 'X', observedAtLedger: 101, sources: ['https://a.example', 'https://b.example'] });
  });
  it('treats "absent on all RPCs" as xdr=null', async () => {
    mockRpc({ 'https://a.example': () => ({ latestLedger: 1, entries: [] }), 'https://b.example': () => ({ latestLedger: 1, entries: [] }) });
    const r = await getEntries(NET, [{ key: KEY, role: 'sac_instance' }], { retries: 0 });
    expect(r.entries[0]!.xdr).toBeNull();
  });
  it('mainnet: a missing entries array cannot agree with an empty array', async () => {
    vi.useFakeTimers();
    try {
      mockRpc({ 'https://a.example': () => ({ latestLedger: 7, entries: [] }), 'https://b.example': () => ({ latestLedger: 7 }) });
      const result = getEntries(NET, [{ key: KEY, role: 'issuer_offer' }], { retries: 0 });
      await Promise.all([expect(result).rejects.toThrow(/only 1 of 2 RPCs answered/), vi.runAllTimersAsync()]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('refuses to pin when RPCs keep disagreeing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
    mockRpc({
      'https://a.example': () => ({ latestLedger: 1, entries: [{ key: KEY, xdr: 'X' }] }),
      'https://b.example': () => ({ latestLedger: 1, entries: [] }),
    });
    await expect(getEntries(NET, [{ key: KEY, role: 'issuer_account' }], { retries: 0 })).rejects.toThrow(/disagree/);
    vi.useRealTimers();
  }, 30000);
  it('mainnet: one RPC down => refuses to pin (no silent fallback to a single RPC)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
    mockRpc({ 'https://a.example': () => new Error('down'), 'https://b.example': () => ({ latestLedger: 7, entries: [{ key: KEY, xdr: 'Y' }] }) });
    await expect(getEntries(NET, [{ key: KEY, role: 'issuer_account' }], { retries: 0 })).rejects.toThrow(/only 1 of 2 RPCs answered/);
    vi.useRealTimers();
  }, 30000);
  it('mainnet: one RPC recovers within the retry rounds => both sources recorded', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
    mockRpc({ 'https://a.example': (n) => (n === 1 ? new Error('down') : { latestLedger: 7, entries: [{ key: KEY, xdr: 'Y', lastModifiedLedgerSeq: 3 }] }), 'https://b.example': () => ({ latestLedger: 7, entries: [{ key: KEY, xdr: 'Y', lastModifiedLedgerSeq: 3 }] }) });
    const r = await getEntries(NET, [{ key: KEY, role: 'issuer_account' }], { retries: 0 });
    expect(r.entries[0]!.sources).toEqual(['https://a.example', 'https://b.example']);
    vi.useRealTimers();
  }, 30000);
  it('mainnet: same XDR but different lastModifiedLedgerSeq => disagreement, refuses to pin', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
    mockRpc({
      'https://a.example': () => ({ latestLedger: 9, entries: [{ key: KEY, xdr: 'X', lastModifiedLedgerSeq: 5, liveUntilLedgerSeq: 900 }] }),
      'https://b.example': () => ({ latestLedger: 9, entries: [{ key: KEY, xdr: 'X', lastModifiedLedgerSeq: 6, liveUntilLedgerSeq: 900 }] }),
    });
    await expect(getEntries(NET, [{ key: KEY, role: 'issuer_account' }], { retries: 0 })).rejects.toThrow(/disagree/);
    vi.useRealTimers();
  }, 30000);
  it('testnet (single configured RPC) still works with that one RPC', async () => {
    const TN: NetworkConfig = { ...NET, name: 'testnet', rpcs: ['https://b.example'] };
    mockRpc({ 'https://b.example': () => ({ latestLedger: 7, entries: [{ key: KEY, xdr: 'Y' }] }) });
    const r = await getEntries(TN, [{ key: KEY, role: 'issuer_account' }], { retries: 0 });
    expect(r.entries[0]).toMatchObject({ xdr: 'Y', sources: ['https://b.example'] });
  });
});

describe('listOffers (P0.2: never assume an empty list)', () => {
  const ISS = 'GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY';
  function mockHorizon(offers: { status: number; body: unknown }) {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/offers')) return new Response(JSON.stringify(offers.body), { status: offers.status });
      if (url.endsWith(`/accounts/${ISS}`)) return new Response(JSON.stringify({ last_modified_ledger: 50, subentry_count: 1 }), { status: 200 });
      return new Response(JSON.stringify({ history_latest_ledger: 99 }), { status: 200 });
    });
  }
  it('a 404 is not proof of "no offers"', async () => {
    mockHorizon({ status: 404, body: { status: 404 } });
    const r = await listOffers(NET, ISS, { retries: 0 });
    expect(r.complete).toBe(false);
  });
  it('a 200 without _embedded.records is not a complete list', async () => {
    mockHorizon({ status: 200, body: { _links: {} } });
    expect((await listOffers(NET, ISS, { retries: 0 })).complete).toBe(false);
  });
  it('a real empty page is complete, with Horizon freshness recorded', async () => {
    mockHorizon({ status: 200, body: { _embedded: { records: [] } } });
    expect(await listOffers(NET, ISS, { retries: 0 })).toMatchObject({ complete: true, listedIds: [], horizonLedger: 99, horizonAccount: { lastModifiedLedger: 50, subentryCount: 1 } });
  });
  it('issuer account changes during pagination (stale offer pages) => no Horizon view recorded', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
    let n = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/offers')) return new Response(JSON.stringify({ _embedded: { records: [] } }), { status: 200 });
      if (url.endsWith(`/accounts/${ISS}`)) return new Response(JSON.stringify({ last_modified_ledger: 50 + n++, subentry_count: 1 }), { status: 200 });
      return new Response(JSON.stringify({ history_latest_ledger: 99 }), { status: 200 });
    });
    const r = await listOffers(NET, ISS, { retries: 0 });
    expect(r.horizonAccount).toBeNull();
    vi.useRealTimers();
  }, 30000);
  it('...and such a listing can never make a bundle CAPPED (P6 fails closed)', async () => {
    // locked-issuer-open-offer has a subentry, so the RPC shortcut does not apply and P6 needs a fresh listing.
    const b = JSON.parse(readFileSync(new URL('../../../fixtures/testnet/locked-issuer-open-offer.json', import.meta.url), 'utf8')) as Bundle;
    b.evidence.entries = b.evidence.entries.filter((e) => e.role !== 'issuer_offer');
    b.evidence.offers = { ...b.evidence.offers, complete: true, listedIds: [], horizonAccount: null };
    b.digest.value = computeDigest(b);
    const v = verifyBundleOffline(b);
    expect(v.recomputed!.status).not.toBe('CAPPED');
    expect(v.recomputed!.paths.find((p) => p.id === 'P6')!.state).toBe('unknown');
  });
  it('records listed offer ids', async () => {
    mockHorizon({ status: 200, body: { _embedded: { records: [{ id: '7' }, { id: 8 }] } } });
    expect((await listOffers(NET, ISS, { retries: 0 })).listedIds).toEqual(['7', '8']);
  });
});

describe('scanApproveEvents (cursor-following, regression for a false "complete")', () => {
  const ISS = 'GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY';
  const SACID = 'CD25MNVTZDL4Y3XBCPCJXGXATV5WUHHOWMYFF4YBEGU5FCPGMYTVG5JY';
  const cur = (ledger: number) => `${(BigInt(ledger) << 32n).toString().padStart(19, '0')}-4294967295`;
  it('decodes the ledger from a TOID cursor', () => {
    expect(cursorToLedger(cur(6247439))).toBe(6247439);
    expect(cursorToLedger('junk')).toBeNull();
  });
  function mockEvents(pages: { events: unknown[]; cursor?: string }[]) {
    let i = 0;
    vi.stubGlobal('fetch', async (_u: string, init: { body: string }) => {
      const req = JSON.parse(init.body) as { method: string };
      let result: unknown;
      if (req.method === 'getLatestLedger') result = { sequence: 1000 };
      else if (i === 0 && req.method === 'getEvents' && JSON.stringify(req).includes('"filters":[]')) result = { events: [], oldestLedger: 100, latestLedger: 1000, cursor: cur(100) };
      else result = { ...pages[Math.min(i++, pages.length - 1)], oldestLedger: 100, latestLedger: 1000 };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
    });
  }
  it('an empty page whose cursor stops short of latest is NOT the end of the window', async () => {
    const ev = { ledger: 950, contractId: SACID, topic: ['t'], value: 'v' };
    mockEvents([{ events: [], cursor: cur(400) }, { events: [], cursor: cur(800) }, { events: [ev], cursor: cur(1001) }]);
    const r = await scanApproveEvents(NET, SACID, ISS, null, { retries: 0 });
    expect(r).toMatchObject({ complete: true, startLedger: 164, endLedger: 1000 });
    expect(r!.events).toHaveLength(1);
  });
  it('a missing cursor leaves the scan incomplete', async () => {
    mockEvents([{ events: [], cursor: cur(400) }, { events: [] }]);
    const r = await scanApproveEvents(NET, SACID, ISS, null, { retries: 0 });
    expect(r).toMatchObject({ complete: false, endLedger: 400 });
  });
});
