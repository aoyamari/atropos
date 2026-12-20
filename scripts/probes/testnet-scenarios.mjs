// Build real testnet scenarios for fixtures. Keys are ephemeral (memory only); only public keys + tx hashes are saved.
import * as S from '@stellar/stellar-sdk';
import { writeFileSync } from 'node:fs';
const { Keypair, Asset, Operation, TransactionBuilder, Networks, rpc, Horizon, Address, Contract, authorizeEntry } = S;
const NP = Networks.TESTNET;
const H = new Horizon.Server('https://horizon-testnet.stellar.org');
const R = new rpc.Server('https://soroban-testnet.stellar.org');
const out = { network: 'testnet', at: new Date().toISOString(), scenarios: {} };
const fund = async (kp) => { for (let i = 0; i < 4; i++) { const r = await fetch('https://friendbot.stellar.org/?addr=' + kp.publicKey()); if (r.ok) return; await new Promise(r => setTimeout(r, 3000)); } throw new Error('friendbot'); };
async function classic(src, ops, signers) {
  const acc = await H.loadAccount(src.publicKey());
  let b = new TransactionBuilder(acc, { fee: '1000', networkPassphrase: NP }); for (const o of ops) b = b.addOperation(o);
  const tx = b.setTimeout(120).build(); for (const s of signers) tx.sign(s);
  try { const r = await H.submitTransaction(tx); return { ok: true, hash: r.hash }; }
  catch (e) { return { ok: false, hash: Buffer.from(tx.hash()).toString('hex'), codes: e?.response?.data?.extras?.result_codes }; }
}
async function soroban(src, op, authSigner) {
  const tx = new TransactionBuilder(await R.getAccount(src.publicKey()), { fee: '1000000', networkPassphrase: NP }).addOperation(op).setTimeout(120).build();
  const sim = await R.simulateTransaction(tx); if (rpc.Api.isSimulationError(sim)) return { ok: false, error: sim.error.slice(0, 300) };
  let auth = sim.result?.auth ?? [];
  if (authSigner) { const latest = (await R.getLatestLedger()).sequence; auth = await Promise.all(auth.map(e => e.credentials.type.startsWith('sorobanCredentialsAddress') ? authorizeEntry(e, authSigner, latest + 50, NP) : e)); }
  const tx2 = new TransactionBuilder(await R.getAccount(src.publicKey()), { fee: '1000000', networkPassphrase: NP }).addOperation(Operation.invokeHostFunction({ func: tx.operations[0].func, auth })).setTimeout(120).build();
  const sim2 = await R.simulateTransaction(tx2); if (rpc.Api.isSimulationError(sim2)) return { ok: false, error: sim2.error.slice(0, 300) };
  const tx3 = rpc.assembleTransaction(tx2, sim2).build(); tx3.sign(src);
  const s = await R.sendTransaction(tx3); let res;
  for (let i = 0; i < 30; i++) { await new Promise(r => setTimeout(r, 2000)); res = await R.getTransaction(s.hash); if (res.status !== 'NOT_FOUND') break; }
  return { ok: res?.status === 'SUCCESS', hash: s.hash, status: res?.status };
}
const must = (label, r) => { console.log(label, JSON.stringify(r)); if (!r.ok) throw new Error(label + ' failed'); return r; };
const LOCK = Operation.setOptions({ masterWeight: 0, lowThreshold: 0, medThreshold: 0, highThreshold: 0 });
const payer = Keypair.random(); await fund(payer);

async function scenario(name, code, fn) {
  const issuer = Keypair.random(); const holder = Keypair.random(); await fund(issuer); await fund(holder);
  const asset = new Asset(code, issuer.publicKey());
  const sc = { asset: `${code}:${issuer.publicKey()}`, issuer: issuer.publicKey(), holder: holder.publicKey(), sac: asset.contractId(NP), steps: [] };
  const step = (label, r) => { sc.steps.push({ label, ...r }); return must(`${name}.${label}`, r); };
  step('trustline', await classic(holder, [Operation.changeTrust({ asset })], [holder]));
  step('issue_1', await classic(issuer, [Operation.payment({ destination: holder.publicKey(), asset, amount: '1' })], [issuer]));
  await fn({ issuer, holder, asset, step, sc });
  out.scenarios[name] = sc;
}

// S1: SAC deployed (admin = issuer), issuer locked => CAPPED
await scenario('locked_sac_admin_issuer', 'ATCAP', async ({ issuer, asset, step }) => {
  step('deploy_sac', await soroban(payer, Operation.createStellarAssetContract({ asset })));
  step('lock', await classic(issuer, [LOCK], [issuer]));
});
// S2: SAC admin handed to another live G account, then issuer locked => MINTABLE SAC_ADMIN_ACCOUNT
await scenario('delegated_admin_account', 'ATDLG', async ({ issuer, holder, asset, step, sc }) => {
  const admin = Keypair.random(); await fund(admin); sc.admin = admin.publicKey();
  step('deploy_sac', await soroban(payer, Operation.createStellarAssetContract({ asset })));
  step('set_admin', await soroban(payer, new Contract(sc.sac).call('set_admin', new Address(admin.publicKey()).toScVal()), issuer));
  step('lock', await classic(issuer, [LOCK], [issuer]));
  step('mint_by_new_admin_after_lock', await soroban(payer, new Contract(sc.sac).call('mint', new Address(holder.publicKey()).toScVal(), S.nativeToScVal(10_000_000n, { type: 'i128' })), admin));
});
// S3: issuer posts a sell offer of its own asset, THEN locks; a stranger fills part of it => MINTABLE OPEN_ISSUER_OFFERS
await scenario('locked_issuer_open_offer', 'ATOFR', async ({ issuer, holder, asset, step }) => {
  step('deploy_sac', await soroban(payer, Operation.createStellarAssetContract({ asset })));
  step('sell_offer', await classic(issuer, [Operation.manageSellOffer({ selling: asset, buying: Asset.native(), amount: '1000', price: '1' })], [issuer]));
  step('lock', await classic(issuer, [LOCK], [issuer]));
  step('stranger_fills_after_lock', await classic(holder, [Operation.manageBuyOffer({ selling: Asset.native(), buying: asset, buyAmount: '5', price: '1' })], [holder]));
  const bal = (await H.loadAccount(holder.publicKey())).balances.find(b => b.asset_code === 'ATOFR'); step('holder_balance_after_fill', { ok: true, balance: bal?.balance });
});
// S4: issuer master 0, only a pre-auth-tx signer reaches thresholds => UNKNOWN PREAUTH_OR_HASHX_SIGNER
await scenario('preauth_signer', 'ATPRE', async ({ issuer, asset, step }) => {
  step('deploy_sac', await soroban(payer, Operation.createStellarAssetContract({ asset })));
  const acc = await H.loadAccount(issuer.publicKey());
  const future = new TransactionBuilder(new S.Account(issuer.publicKey(), (BigInt(acc.sequence) + 1n).toString()), { fee: '1000', networkPassphrase: NP }).addOperation(Operation.bumpSequence({ bumpTo: '0' })).setTimeout(0).build();
  step('add_preauth_and_lock', await classic(issuer, [Operation.setOptions({ signer: { preAuthTx: future.hash(), weight: 1 }, masterWeight: 0, lowThreshold: 1, medThreshold: 1, highThreshold: 1 })], [issuer]));
});
// S5: issuer merged away (no SAC) => MINTABLE MERGED_ISSUER
await scenario('merged_issuer', 'ATMRG', async ({ issuer, step }) => {
  step('merge_issuer', await classic(issuer, [Operation.accountMerge({ destination: payer.publicKey() })], [issuer]));
});
// S6: SAC never deployed, issuer locked => CAPPED via createStellarAssetContract simulation proof
await scenario('locked_no_sac', 'ATNOS', async ({ issuer, step }) => {
  step('lock', await classic(issuer, [LOCK], [issuer]));
});
writeFileSync(new URL('../../evidence/testnet-scenarios.json', import.meta.url), JSON.stringify(out, null, 2));
console.log('saved');
