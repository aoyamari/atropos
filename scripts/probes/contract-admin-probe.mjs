// Probe: hand-assembled __check_auth contracts as SAC admin on testnet (permissive => mint works, deny => fails).
import { Chain, labNetwork, checkAuthWasm, sha256, Keypair, Asset, Operation } from '@atropos/lab';
const c = new Chain(labNetwork('testnet'), console.log);
const bank = Keypair.random(), ops = Keypair.random(), holder = Keypair.random();
const iP = Keypair.random(), iD = Keypair.random();
await c.friendbot(bank.publicKey());
console.log('create', await c.classic(bank, [ops, holder, iP, iD].map(k => Operation.createAccount({ destination: k.publicKey(), startingBalance: '50' })), [bank]));
const out = {};
for (const [kind, iss] of [['permissive', iP], ['deny', iD]]) {
  const asset = new Asset(kind === 'permissive' ? 'CPERM' : 'CDENY', iss.publicKey());
  const sac = asset.contractId(c.net.passphrase);
  const wasm = checkAuthWasm(kind);
  console.log(kind, 'wasm bytes', wasm.length);
  console.log(' upload', await c.uploadWasm(ops, wasm));
  const { res, contractId } = await c.deployWasm(ops, sha256(wasm), sha256(new TextEncoder().encode(kind + Date.now())));
  console.log(' deploy', res, contractId);
  console.log(' trust', await c.classic(holder, [Operation.changeTrust({ asset })], [holder]));
  console.log(' sac', await c.deploySac(ops, asset));
  console.log(' set_admin', await c.soroban(ops, c.setAdminOp(sac, contractId), new Map([[iss.publicKey(), iss]])));
  console.log(' lock', await c.classic(iss, [Operation.setOptions({ masterWeight: 0, lowThreshold: 0, medThreshold: 0, highThreshold: 0 })], [iss]));
  console.log(' admin now', await c.sacAdmin(sac));
  const before = await c.balance(holder.publicKey(), asset);
  const m = await c.soroban(ops, c.mintOp(sac, holder.publicKey(), 1_000_000n), new Map([[contractId, 'contract']]), { forceSubmit: true });
  console.log(' MINT via contract admin', m, 'balance', before, '->', await c.balance(holder.publicKey(), asset));
}
