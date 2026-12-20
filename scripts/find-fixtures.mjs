// Read-only mainnet scan to find real fixture candidates. Usage: node scripts/find-fixtures.mjs <pages> [asc|desc] [cursor]
import { accountKey, instanceKey, decodeInstance, decodeAccount, authorityOf, sacContractId } from '@atropos/core';
import { NETWORKS, rpcCall } from '@atropos/fetch';
const net = NETWORKS.mainnet; const pages = Number(process.argv[2] ?? 20); const order = process.argv[3] ?? 'asc';
let url = `${net.horizon}/assets?order=${order}&limit=200${process.argv[4] ? '&cursor=' + process.argv[4] : ''}`; const assets = [];
for (let i = 0; i < pages && url; i++) { const j = await (await fetch(url)).json(); const rec = j._embedded?.records ?? []; if (!rec.length) break; assets.push(...rec); url = j._links?.next?.href; }
const rpc = net.rpcs[i => 0] ?? net.rpcs[0];
const found = { capped: [], gAdmin: [], archived: [], contractAdmin: 0, live: 0 };
const cands = assets.map(a => ({ code: a.asset_code, issuer: a.asset_issuer, accounts: a.accounts?.authorized ?? a.num_accounts, amount: a.balances?.authorized ?? a.amount, sac: sacContractId(a.asset_code, a.asset_issuer, net.passphrase) }));
const sacHits = [];
for (let i = 0; i < cands.length; i += 200) {
  const ch = cands.slice(i, i + 200); const keys = ch.map(c => instanceKey(c.sac));
  const r = await rpcCall(net.rpcs[0], 'getLedgerEntries', { keys });
  const m = new Map(r.entries.map(e => [e.key, e]));
  ch.forEach((c, k) => { const e = m.get(keys[k]); if (e) sacHits.push({ ...c, e, latest: r.latestLedger }); });
}
for (const h of sacHits) {
  const info = decodeInstance(h.e.xdr); const archived = !h.e.liveUntilLedgerSeq || h.e.liveUntilLedgerSeq < h.latest;
  h.admin = info.admin; h.archived = archived;
  if (archived) found.archived.push({ code: h.code, issuer: h.issuer, admin: info.admin, liveUntil: h.e.liveUntilLedgerSeq });
  else found.live++;
  if (info.admin.kind === 'contract') found.contractAdmin++;
  if (info.admin.kind === 'account' && info.admin.id !== h.issuer && !archived) found.gAdmin.push({ code: h.code, issuer: h.issuer, admin: info.admin.id, accounts: h.accounts });
}
// issuer lock status for live SACs with admin == issuer
const adm = sacHits.filter(h => !h.archived && h.admin.kind === 'account' && h.admin.id === h.issuer);
for (let i = 0; i < adm.length; i += 200) {
  const ch = adm.slice(i, i + 200); const keys = ch.map(c => accountKey(c.issuer));
  const r = await rpcCall(net.rpcs[0], 'getLedgerEntries', { keys }); const m = new Map(r.entries.map(e => [e.key, e]));
  ch.forEach((c, k) => { const e = m.get(keys[k]); if (!e) return; const a = decodeAccount(c.issuer, { xdr: e.xdr }); const au = authorityOf(a);
    if (au.authority === 'no') found.capped.push({ code: c.code, issuer: c.issuer, accounts: c.accounts, amount: c.amount, subEntries: a.numSubEntries, signers: a.signers.length, th: a.thresholds }); });
}
console.log(JSON.stringify({ scanned: assets.length, sacs: sacHits.length, live: found.live, archived: found.archived.length, contractAdmin: found.contractAdmin, gAdmin: found.gAdmin.slice(0, 10), capped: found.capped.slice(0, 15), archivedSample: found.archived.slice(0, 5), cursor: assets.at(-1)?.paging_token }, null, 1));
