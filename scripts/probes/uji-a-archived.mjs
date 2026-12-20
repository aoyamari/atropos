// Uji A: how does Protocol-30 RPC getLedgerEntries report an ARCHIVED SAC CONTRACT_INSTANCE,
// vs a SAC that was never deployed? Read-only. Usage: node uji-a-archived.mjs <testnet|mainnet> [pages]
import * as S from '@stellar/stellar-sdk';
import { writeFileSync } from 'node:fs';
const net = process.argv[2] ?? 'testnet'; const pages = Number(process.argv[3] ?? 10);
const cfg = net === 'mainnet'
  ? { h: 'https://horizon.stellar.org', r: 'https://mainnet.sorobanrpc.com', np: S.Networks.PUBLIC }
  : { h: 'https://horizon-testnet.stellar.org', r: 'https://soroban-testnet.stellar.org', np: S.Networks.TESTNET };
const X = S.xdr;
const instKey = (cid) => new S.Contract(cid).getFootprint().toXdr('base64');
async function rpcCall(method, params) {
  const r = await fetch(cfg.r, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return r.json();
}
// collect assets (oldest first: older SACs more likely to be archived)
let url = `${cfg.h}/assets?order=asc&limit=200`; const assets = [];
for (let i = 0; i < pages && url; i++) { const j = await (await fetch(url)).json(); const rec = j._embedded?.records ?? []; if (!rec.length) break; for (const a of rec) assets.push(a); url = j._links?.next?.href; }
const withSac = assets.filter(a => a.contract_id); // Horizon reports contract_id when SAC known
console.log('assets', assets.length, 'horizon contract_id present', withSac.length);
const cands = assets.map(a => ({ code: a.asset_code, issuer: a.asset_issuer, horizon_contract_id: a.contract_id ?? null, sac: new S.Asset(a.asset_code, a.asset_issuer).contractId(cfg.np) }));
const results = { live: [], archived: [], absent: [] }; let latest = null; let sample = {};
for (let i = 0; i < cands.length; i += 200) {
  const chunk = cands.slice(i, i + 200);
  const keys = chunk.map(c => instKey(c.sac));
  const j = await rpcCall('getLedgerEntries', { keys });
  if (j.error) { console.log('rpc error', j.error); break; }
  latest = j.result.latestLedger;
  const byKey = new Map(j.result.entries.map(e => [e.key, e]));
  chunk.forEach((c, k) => {
    const e = byKey.get(keys[k]);
    if (!e) { results.absent.push(c); return; }
    const fields = Object.keys(e);
    const st = e.liveUntilLedgerSeq !== undefined && e.liveUntilLedgerSeq < latest ? 'archived' : 'live';
    results[st].push({ ...c, liveUntilLedgerSeq: e.liveUntilLedgerSeq, lastModifiedLedgerSeq: e.lastModifiedLedgerSeq, fields, extKeys: Object.keys(e).filter(f => !['key', 'xdr', 'lastModifiedLedgerSeq', 'liveUntilLedgerSeq'].includes(f)) });
    if (!sample[st]) sample[st] = { ...e, xdr: e.xdr.slice(0, 120) + '…' };
  });
}
console.log('latestLedger', latest, 'live', results.live.length, 'archived', results.archived.length, 'absent', results.absent.length);
console.log('sample', JSON.stringify(sample, null, 1).slice(0, 2500));
// absent but Horizon says a contract_id exists? (would be the dangerous "archived but invisible" case)
const absentButHorizonKnows = results.absent.filter(c => c.horizon_contract_id);
console.log('absent while Horizon has contract_id:', absentButHorizonKnows.length);
writeFileSync(new URL(`../../evidence/uji-a-${net}.json`, import.meta.url), JSON.stringify({ net, rpc: cfg.r, latestLedger: latest, counts: { assets: assets.length, live: results.live.length, archived: results.archived.length, absent: results.absent.length, absentButHorizonKnows: absentButHorizonKnows.length }, sample, archived: results.archived.slice(0, 20), liveSample: results.live.slice(0, 5), absentSample: results.absent.slice(0, 5), absentButHorizonKnows: absentButHorizonKnows.slice(0, 20) }, null, 2));
