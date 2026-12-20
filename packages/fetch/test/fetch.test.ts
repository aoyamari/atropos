import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEntries, parseTarget, type NetworkConfig } from '../src/index.js';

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
  it('refuses to pin when RPCs keep disagreeing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
    mockRpc({
      'https://a.example': () => ({ latestLedger: 1, entries: [{ key: KEY, xdr: 'X' }] }),
      'https://b.example': () => ({ latestLedger: 1, entries: [] }),
    });
    await expect(getEntries(NET, [{ key: KEY, role: 'issuer_account' }], { retries: 0 })).rejects.toThrow(/disagree/);
    vi.useRealTimers();
  }, 30000);
  it('falls back to the RPCs that answer', async () => {
    mockRpc({ 'https://a.example': () => new Error('down'), 'https://b.example': () => ({ latestLedger: 7, entries: [{ key: KEY, xdr: 'Y' }] }) });
    const r = await getEntries(NET, [{ key: KEY, role: 'issuer_account' }], { retries: 0 });
    expect(r.entries[0]).toMatchObject({ xdr: 'Y', sources: ['https://b.example'] });
  });
});
