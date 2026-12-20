// Uji B (C16): issuer master_weight=0, no other signers, thresholds 0/0/0.
// Does a classic payment AND a Soroban SAC.mint get rejected? Testnet only.
// Keys are ephemeral (in memory only); only public keys + tx hashes are written.
import * as S from '@stellar/stellar-sdk';
import { writeFileSync } from 'node:fs';
const { Keypair, Asset, Operation, TransactionBuilder, Networks, rpc, Horizon, nativeToScVal, Address, Contract, authorizeEntry, xdr } = S;
const NP = Networks.TESTNET;
const H = new Horizon.Server('https://horizon-testnet.stellar.org');
const R = new rpc.Server('https://soroban-testnet.stellar.org');
const out = { network: 'testnet', startedAt: new Date().toISOString(), steps: [] };
const log = (k, v) => { out.steps.push({ step: k, ...v }); console.log(k, JSON.stringify(v)); };
const fund = async (kp) => { const r = await fetch('https://friendbot.stellar.org/?addr=' + kp.publicKey()); if (!r.ok) throw new Error('friendbot ' + r.status); };
const issuer = Keypair.random(), holder = Keypair.random(), deployer = Keypair.random();
out.accounts = { issuer: issuer.publicKey(), holder: holder.publicKey(), deployer: deployer.publicKey() };
await Promise.all([fund(issuer), fund(holder), fund(deployer)]);
const asset = new Asset('ATRB', issuer.publicKey());
const sac = asset.contractId(NP); out.sac = sac;

async function classic(srcKp, ops, signers) {
  const acc = await H.loadAccount(srcKp.publicKey());
  let b = new TransactionBuilder(acc, { fee: '1000', networkPassphrase: NP });
  for (const o of ops) b = b.addOperation(o);
  const tx = b.setTimeout(120).build();
  for (const s of signers) tx.sign(s);
  try { const r = await H.submitTransaction(tx); return { ok: true, hash: r.hash }; }
  catch (e) { const ex = e?.response?.data?.extras; return { ok: false, hash: Buffer.from(tx.hash()).toString('hex'), result_codes: ex?.result_codes, status: e?.response?.status }; }
}
async function soroban(srcKp, op, authSigner /* Keypair|null|'empty' */) {
  const acc = await R.getAccount(srcKp.publicKey());
  const tx = new TransactionBuilder(acc, { fee: '1000000', networkPassphrase: NP }).addOperation(op).setTimeout(120).build();
  const sim = await R.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) return { ok: false, stage: 'simulate', error: sim.error.slice(0, 600) };
  const latest = (await R.getLatestLedger()).sequence;
  let auth = sim.result?.auth ?? [];
  const authInfo = auth.map(a => a.credentials.type);
  if (authSigner) {
    auth = await Promise.all(auth.map(async (e) => {
      if (!e.credentials.type.startsWith('sorobanCredentialsAddress')) return e;
      if (authSigner === 'empty') { // address credential with empty signature vec
        const X = S.xdr; const v2 = e.credentials.type === 'sorobanCredentialsAddressV2'; const c = v2 ? e.credentials.addressV2 : e.credentials.address;
        return X.SorobanAuthorizationEntry.fromXdrObject ? new X.SorobanAuthorizationEntry({ credentials: X.SorobanCredentials[v2 ? 'sorobanCredentialsAddressV2' : 'sorobanCredentialsAddress'](new X.SorobanAddressCredentials({ address: c.address, nonce: c.nonce, signatureExpirationLedger: latest + 50, signature: X.ScVal.scvVec([]) })), rootInvocation: e.rootInvocation }) : e;
      }
      return authorizeEntry(e, authSigner, latest + 50, NP);
    }));
  }
  const func = tx.operations[0].func;
  const acc2 = await R.getAccount(srcKp.publicKey());
  const tx2 = new TransactionBuilder(acc2, { fee: '1000000', networkPassphrase: NP }).addOperation(Operation.invokeHostFunction({ func, auth })).setTimeout(120).build();
  // re-simulate in enforcing mode to get correct footprint/resources with signed auth
  const sim2 = await R.simulateTransaction(tx2);
  if (rpc.Api.isSimulationError(sim2)) {
    // Still submit with first-sim resources so the *network* (not only sim) rejects it.
    const tx2a = rpc.assembleTransaction(tx2, sim).build(); tx2a.sign(srcKp);
    const s = await R.sendTransaction(tx2a);
    let st = s.status, res = null;
    if (s.status === 'PENDING') { for (let i = 0; i < 30; i++) { await new Promise(r => setTimeout(r, 2000)); res = await R.getTransaction(s.hash); if (res.status !== 'NOT_FOUND') break; } st = res?.status; }
    return { ok: st === 'SUCCESS', stage: 'enforce-sim-failed-then-submitted', authInfo, simError: sim2.error.slice(0, 600), hash: s.hash, sendStatus: s.status, final: st, errorResult: s.errorResult?.result?.type, resultXdr: res?.resultXdr?.result?.type };
  }
  const tx3 = rpc.assembleTransaction(tx2, sim2).build(); tx3.sign(srcKp);
  const s = await R.sendTransaction(tx3);
  let res = null;
  if (s.status === 'PENDING') { for (let i = 0; i < 30; i++) { await new Promise(r => setTimeout(r, 2000)); res = await R.getTransaction(s.hash); if (res.status !== 'NOT_FOUND') break; } }
  return { ok: res?.status === 'SUCCESS', authInfo, hash: s.hash, sendStatus: s.status, final: res?.status };
}
const mintOp = (amt) => new Contract(sac).call('mint', new Address(holder.publicKey()).toScVal(), nativeToScVal(BigInt(amt), { type: 'i128' }));

log('trustline', await classic(holder, [Operation.changeTrust({ asset })], [holder]));
log('deploy_sac', await soroban(deployer, Operation.createStellarAssetContract({ asset }), null));
log('baseline_payment_before_lock', await classic(issuer, [Operation.payment({ destination: holder.publicKey(), asset, amount: '1' })], [issuer]));
log('baseline_sac_mint_before_lock', await soroban(deployer, mintOp(10_000_000), issuer));
log('lock_issuer', await classic(issuer, [Operation.setOptions({ masterWeight: 0, lowThreshold: 0, medThreshold: 0, highThreshold: 0 })], [issuer]));
const acct = await H.loadAccount(issuer.publicKey());
log('issuer_state_after_lock', { ok: true, thresholds: acct.thresholds, signers: acct.signers, flags: acct.flags });
// Attempts after lock
log('A1_payment_signed_by_master', await classic(issuer, [Operation.payment({ destination: holder.publicKey(), asset, amount: '1' })], [issuer]));
log('A2_payment_op_source_issuer_no_issuer_sig', await classic(holder, [Operation.payment({ source: issuer.publicKey(), destination: holder.publicKey(), asset, amount: '1' })], [holder]));
log('A3_issuer_source_tx_no_signatures', await classic(issuer, [Operation.payment({ destination: holder.publicKey(), asset, amount: '1' })], []));
log('B1_sac_mint_auth_signed_by_master', await soroban(deployer, mintOp(10_000_000), issuer));
log('B2_sac_mint_auth_empty_signature_vec', await soroban(deployer, mintOp(10_000_000), 'empty'));
log('B3_sac_mint_unsigned_sim_auth_as_is', await soroban(deployer, mintOp(10_000_000), null));
log('B4_sac_set_admin_signed_by_master', await soroban(deployer, new Contract(sac).call('set_admin', new Address(holder.publicKey()).toScVal()), issuer));
const bal = (await H.loadAccount(holder.publicKey())).balances.find(b => b.asset_code === 'ATRB');
log('holder_final_balance', { ok: true, balance: bal?.balance });
out.finishedAt = new Date().toISOString();
writeFileSync(new URL('../../evidence/uji-b-c16-testnet.json', import.meta.url), JSON.stringify(out, null, 2));
