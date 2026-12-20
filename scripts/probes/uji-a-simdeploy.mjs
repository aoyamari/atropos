// Uji A part 2: does simulating createStellarAssetContract distinguish live / archived / never-deployed?
// Read-only (simulate only, never submitted). Usage: node uji-a-simdeploy.mjs <testnet|mainnet>
import * as S from '@stellar/stellar-sdk';
import { readFileSync, writeFileSync } from 'node:fs';
const net = process.argv[2] ?? 'testnet';
const ev = JSON.parse(readFileSync(new URL(`../../evidence/uji-a-${net}.json`, import.meta.url)));
const cfg = net === 'mainnet' ? { h: 'https://horizon.stellar.org', rpcs: ['https://mainnet.sorobanrpc.com', 'https://rpc.lightsail.network'], np: S.Networks.PUBLIC }
  : { h: 'https://horizon-testnet.stellar.org', rpcs: ['https://soroban-testnet.stellar.org'], np: S.Networks.TESTNET };
async function horizonAccount(id) { const r = await fetch(`${cfg.h}/accounts/${id}`); return r.ok ? r.json() : null; }
async function simDeploy(rpcUrl, code, issuer, srcId) {
  const R = new S.rpc.Server(rpcUrl);
  const acc = new S.Account(srcId, '0'); // sequence irrelevant for simulation
  const tx = new S.TransactionBuilder(acc, { fee: '100', networkPassphrase: cfg.np }).addOperation(S.Operation.createStellarAssetContract({ asset: new S.Asset(code, issuer) })).setTimeout(0).build();
  let sim; for (let i = 0; i < 6; i++) { try { sim = await R.simulateTransaction(tx); break; } catch (e) { if (i === 5) return { ok: false, error: 'rpc: ' + (e.message ?? JSON.stringify(e)) }; await new Promise(r => setTimeout(r, 1500 * (i + 1))); } }
  return S.rpc.Api.isSimulationError(sim) ? { ok: false, error: sim.error.split('\n')[0].slice(0, 200) } : { ok: true };
}
// pick a source account that exists: any live account; use first archived entry's issuer if it exists else a well-known one
const src = net === 'mainnet' ? 'GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY' : null;
const out = { net, cases: [] };
const pick = [];
for (const a of ev.archived.slice(0, 3)) pick.push({ kind: 'archived', ...a });
const raw = JSON.parse(readFileSync(new URL(`../../evidence/uji-a-${net}.json`, import.meta.url)));
for (const a of (raw.liveSample ?? []).slice(0, 2)) pick.push({ kind: 'live', ...a });
for (const a of (raw.absentSample ?? []).slice(0, 3)) pick.push({ kind: 'absent', ...a });
for (const c of pick) {
  const issuerAcc = await horizonAccount(c.issuer);
  const source = src ?? (issuerAcc ? c.issuer : 'GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR');
  for (const u of cfg.rpcs) {
    const r = await simDeploy(u, c.code, c.issuer, source);
    out.cases.push({ kind: c.kind, code: c.code, issuer: c.issuer, sac: c.sac, issuerExists: !!issuerAcc, rpc: u, ...r });
    console.log(c.kind.padEnd(8), c.code.padEnd(12), c.sac, u.replace('https://', '').padEnd(28), JSON.stringify(r));
  }
}
writeFileSync(new URL(`../../evidence/uji-a-simdeploy-${net}.json`, import.meta.url), JSON.stringify(out, null, 2));
