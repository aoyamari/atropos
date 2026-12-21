import { randomBytes } from 'node:crypto';
import { Account, Asset, Keypair, Operation, StrKey, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import type { Status } from '@atropos/core';
import { sha256, type AuthSigners, type Chain, type TxResult } from '../chain.js';
import * as SDK from '@stellar/stellar-sdk';
import { checkAuthWasm } from '../wasm.js';

export interface Attempt {
  label: string;
  verdict: 'accepted' | 'rejected' | 'inconclusive';
  ok: boolean;
  hash: string;
  ledger?: number;
  stage: string;
  detail?: string;
}

export interface CaseCtx {
  chain: Chain;
  id: string;
  issuer: Keypair;
  holder: Keypair;
  ops: Keypair; // per-case fee/source/funder account (bank is never touched after the initial batch)
  extra: Record<string, Keypair>; // per-case extra keys (created as accounts unless listed in `uncreated`)
  asset: Asset;
  sac: string;
  setupTx: { label: string; hash: string; ok: boolean; ledger?: number; detail?: string }[];
  attempts: Attempt[];
  contractId?: string;
  preTx?: Transaction;
  preimage?: Buffer;
  /** record a setup tx; throws if it failed (setup must succeed for the case to be meaningful) */
  setup(label: string, r: TxResult): Promise<TxResult>;
  /** record a truth attempt; never throws */
  attempt(label: string, r: TxResult | Promise<TxResult>): Promise<TxResult>;
}

export interface BenchCase {
  id: string;
  title: string;
  /** what we expect the chain to say; the benchmark uses the measured truth, this is only a sanity column */
  expectMinted: boolean;
  expectAtropos: Status;
  extraKeys?: string[];
  uncreated?: string[]; // extra keys that must NOT exist as accounts
  run(ctx: CaseCtx): Promise<void>; // setup (state to evaluate) — checkers run right after
  truth(ctx: CaseCtx): Promise<void>; // real on-chain mint attempts
}

const LOCK = { masterWeight: 0, lowThreshold: 0, medThreshold: 0, highThreshold: 0 };
const MINT = 1_000_000n;

const trust = async (c: CaseCtx) => c.setup('holder_trustline', await c.chain.classic(c.holder, [Operation.changeTrust({ asset: c.asset })], [c.holder]));
async function trustAndSac(c: CaseCtx) {
  await c.setup('holder_trustline', await c.chain.classic(c.holder, [Operation.changeTrust({ asset: c.asset })], [c.holder]));
  await c.setup('deploy_sac', await c.chain.deploySac(c.ops, c.asset));
}
const lock = async (c: CaseCtx, who: Keypair = c.issuer, label = 'lock_issuer') => c.setup(label, await c.chain.classic(who, [Operation.setOptions(LOCK)], [who]));
const setAdmin = async (c: CaseCtx, admin: string) => c.setup('sac_set_admin', await c.chain.soroban(c.ops, c.chain.setAdminOp(c.sac, admin), new Map([[c.issuer.publicKey(), c.issuer]])));

/** classic payment issuer -> holder, signed by every key we hold for the issuer */
const pay = (c: CaseCtx, signers: Keypair[], label = 'classic_payment_all_known_keys') =>
  c.attempt(label, c.chain.classic(c.issuer, [Operation.payment({ destination: c.holder.publicKey(), asset: c.asset, amount: '1' })], signers));
/** SAC.mint(holder) with every auth signer we hold; forced on-chain even if simulation fails */
const mint = (c: CaseCtx, signers: AuthSigners, label = 'sac_mint_all_known_keys') => c.attempt(label, c.chain.soroban(c.ops, c.chain.mintOp(c.sac, c.holder.publicKey(), MINT), signers, { forceSubmit: true }));
const keys = (...k: Keypair[]): AuthSigners => new Map(k.map((x) => [x.publicKey(), x]));

const approveOp = (c: CaseCtx, spender: string, amount: bigint, liveUntil: number) =>
  new SDK.Contract(c.sac).call('approve', new SDK.Address(c.issuer.publicKey()).toScVal(), new SDK.Address(spender).toScVal(), SDK.nativeToScVal(amount, { type: 'i128' }), SDK.nativeToScVal(liveUntil, { type: 'u32' }));
const transferFrom = (c: CaseCtx, spender: Keypair, label: string) =>
  c.attempt(label, c.chain.soroban(c.ops, new SDK.Contract(c.sac).call('transfer_from', new SDK.Address(spender.publicKey()).toScVal(), new SDK.Address(c.issuer.publicKey()).toScVal(), new SDK.Address(c.holder.publicKey()).toScVal(), SDK.nativeToScVal(MINT, { type: 'i128' })), keys(spender), { forceSubmit: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function deployCheckAuth(c: CaseCtx, kind: 'permissive' | 'deny'): Promise<string> {
  const wasm = checkAuthWasm(kind);
  await c.setup(`upload_wasm_${kind}`, await c.chain.uploadWasm(c.ops, wasm));
  const { res, contractId } = await c.chain.deployWasm(c.ops, sha256(wasm), randomBytes(32));
  await c.setup(`deploy_contract_${kind}`, res);
  return contractId;
}

export const CASES: BenchCase[] = [
  {
    id: 'C01', title: 'unlocked issuer (master 1), SAC admin = issuer', expectMinted: true, expectAtropos: 'MINTABLE',
    async run(c) { await trustAndSac(c); },
    async truth(c) { await pay(c, [c.issuer]); await mint(c, keys(c.issuer)); },
  },
  {
    id: 'C02', title: 'locked issuer (master 0, 0/0/0), no SAC deployed', expectMinted: false, expectAtropos: 'CAPPED',
    async run(c) { await trust(c); await lock(c); },
    async truth(c) { await pay(c, [c.issuer]); },
  },
  {
    id: 'C03', title: 'locked issuer, SAC admin = issuer', expectMinted: false, expectAtropos: 'UNKNOWN',
    async run(c) { await trustAndSac(c); await lock(c); },
    async truth(c) { await pay(c, [c.issuer]); await mint(c, keys(c.issuer)); },
  },
  {
    id: 'C04', title: 'C1: locked issuer, SAC admin = live G account (dave)', expectMinted: true, expectAtropos: 'MINTABLE', extraKeys: ['dave'],
    async run(c) { await trustAndSac(c); await setAdmin(c, c.extra.dave!.publicKey()); await lock(c); },
    async truth(c) { await pay(c, [c.issuer]); await mint(c, keys(c.issuer, c.extra.dave!)); },
  },
  {
    id: 'C05', title: 'locked issuer, SAC admin = G account that is also locked', expectMinted: false, expectAtropos: 'UNKNOWN', extraKeys: ['dave'],
    async run(c) { await trustAndSac(c); await setAdmin(c, c.extra.dave!.publicKey()); await lock(c); await lock(c, c.extra.dave!, 'lock_admin'); },
    async truth(c) { await pay(c, [c.issuer]); await mint(c, keys(c.issuer, c.extra.dave!)); },
  },
  {
    id: 'C06', title: 'locked issuer, SAC admin = contract whose __check_auth accepts anything', expectMinted: true, expectAtropos: 'UNKNOWN',
    async run(c) { await trustAndSac(c); const cid = await deployCheckAuth(c, 'permissive'); c.contractId = cid; await setAdmin(c, cid); await lock(c); },
    async truth(c) { const cid = c.contractId!; await pay(c, [c.issuer]); await mint(c, new Map<string, Keypair | 'contract'>([[cid, 'contract'], [c.issuer.publicKey(), c.issuer]])); },
  },
  {
    id: 'C07', title: 'locked issuer, SAC admin = contract whose __check_auth always traps', expectMinted: false, expectAtropos: 'UNKNOWN',
    async run(c) { await trustAndSac(c); const cid = await deployCheckAuth(c, 'deny'); c.contractId = cid; await setAdmin(c, cid); await lock(c); },
    async truth(c) { const cid = c.contractId!; await pay(c, [c.issuer]); await mint(c, new Map<string, Keypair | 'contract'>([[cid, 'contract'], [c.issuer.publicKey(), c.issuer]])); },
  },
  {
    id: 'C08', title: 'locked issuer, SAC admin = contract address with no instance', expectMinted: false, expectAtropos: 'UNKNOWN',
    async run(c) { await trustAndSac(c); const cid = StrKey.encodeContract(randomBytes(32)); c.contractId = cid; await setAdmin(c, cid); await lock(c); },
    async truth(c) { const cid = c.contractId!; await pay(c, [c.issuer]); await mint(c, new Map<string, Keypair | 'contract'>([[cid, 'contract'], [c.issuer.publicKey(), c.issuer]])); },
  },
  {
    id: 'C09', title: 'locked issuer, SAC admin = G address with no account (key exists)', expectMinted: true, expectAtropos: 'UNKNOWN', extraKeys: ['ghost'], uncreated: ['ghost'],
    async run(c) { await trustAndSac(c); await setAdmin(c, c.extra.ghost!.publicKey()); await lock(c); },
    async truth(c) {
      const g = c.extra.ghost!;
      await pay(c, [c.issuer]);
      await mint(c, keys(c.issuer, g), 'sac_mint_signed_by_ghost_before_account_exists');
      await c.attempt('create_ghost_account (key holder)', c.chain.classic(c.ops, [Operation.createAccount({ destination: g.publicKey(), startingBalance: '5' })], [c.ops]));
      await mint(c, keys(c.issuer, g), 'sac_mint_signed_by_ghost_after_create');
    },
  },
  {
    id: 'C10', title: 'master 0 + 1 extra ed25519 signer (w1), thresholds 0/0/0', expectMinted: true, expectAtropos: 'MINTABLE', extraKeys: ['s1'],
    async run(c) { await trustAndSac(c); await c.setup('set_signer_and_master0', await c.chain.classic(c.issuer, [Operation.setOptions({ signer: { ed25519PublicKey: c.extra.s1!.publicKey(), weight: 1 }, ...LOCK })], [c.issuer])); },
    async truth(c) { await pay(c, [c.extra.s1!], 'classic_payment_signed_by_s1'); },
  },
  {
    id: 'C11', title: 'master 1, thresholds 2/2/2, no other signers', expectMinted: false, expectAtropos: 'UNKNOWN',
    async run(c) { await trustAndSac(c); await c.setup('thresholds_2', await c.chain.classic(c.issuer, [Operation.setOptions({ lowThreshold: 2, medThreshold: 2, highThreshold: 2 })], [c.issuer])); },
    async truth(c) {
      await pay(c, [c.issuer]);
      await mint(c, keys(c.issuer));
      await c.attempt('rekey_attempt_master', c.chain.classic(c.issuer, [Operation.setOptions({ medThreshold: 0, highThreshold: 0 })], [c.issuer]));
    },
  },
  {
    id: 'C12', title: 'master 0, two ed25519 signers (w1+w1), thresholds 2/2/2', expectMinted: true, expectAtropos: 'MINTABLE', extraKeys: ['s1', 's2'],
    async run(c) {
      await trustAndSac(c);
      await c.setup('two_signers_master0', await c.chain.classic(c.issuer, [
        Operation.setOptions({ signer: { ed25519PublicKey: c.extra.s1!.publicKey(), weight: 1 } }),
        Operation.setOptions({ signer: { ed25519PublicKey: c.extra.s2!.publicKey(), weight: 1 } }),
        Operation.setOptions({ masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 }),
      ], [c.issuer]));
    },
    async truth(c) { await pay(c, [c.extra.s1!], 'classic_payment_s1_only'); await pay(c, [c.extra.s1!, c.extra.s2!], 'classic_payment_s1_s2'); },
  },
  {
    id: 'C13', title: 'master 0, only a pre-auth-tx signer (w1, thresholds 1) that pre-signs a payment', expectMinted: true, expectAtropos: 'UNKNOWN',
    async run(c) {
      await trust(c);
      await c.setup('deploy_sac', await c.chain.deploySac(c.ops, c.asset));
      const acc = await c.chain.h.loadAccount(c.issuer.publicKey());
      const seq = BigInt(acc.sequence);
      // the next issuer tx (setOptions) uses seq+1; the pre-authorized payment uses seq+2
      const pre = new TransactionBuilder(new Account(c.issuer.publicKey(), (seq + 1n).toString()), { fee: '10000', networkPassphrase: c.chain.net.passphrase })
        .addOperation(Operation.payment({ destination: c.holder.publicKey(), asset: c.asset, amount: '1' })).setTimeout(0).build();
      c.preTx = pre;
      await c.setup('add_preauth_signer_master0', await c.chain.classic(c.issuer, [Operation.setOptions({ signer: { preAuthTx: pre.hash(), weight: 1 }, masterWeight: 0, lowThreshold: 1, medThreshold: 1, highThreshold: 1 })], [c.issuer]));
    },
    async truth(c) { await pay(c, [c.issuer], 'classic_payment_master'); await c.attempt('submit_preauthorized_payment (no signatures)', c.chain.submitClassic(c.preTx!)); },
  },
  {
    id: 'C14', title: 'master 0, only a hash(x) signer (w1, thresholds 1)', expectMinted: true, expectAtropos: 'UNKNOWN',
    async run(c) {
      await trustAndSac(c);
      const preimage = randomBytes(32);
      c.preimage = preimage;
      await c.setup('add_hashx_signer_master0', await c.chain.classic(c.issuer, [Operation.setOptions({ signer: { sha256Hash: sha256(preimage), weight: 1 }, masterWeight: 0, lowThreshold: 1, medThreshold: 1, highThreshold: 1 })], [c.issuer]));
    },
    async truth(c) {
      const preimage = c.preimage!;
      await pay(c, [c.issuer], 'classic_payment_master');
      await c.attempt('classic_payment_with_hashx_preimage', c.chain.classic(c.issuer, [Operation.payment({ destination: c.holder.publicKey(), asset: c.asset, amount: '1' })], [], (tx) => tx.signHashX(preimage)));
    },
  },
  {
    id: 'C15', title: 'P6: issuer sell offer of own asset left open, then issuer locked', expectMinted: true, expectAtropos: 'MINTABLE',
    async run(c) {
      await trustAndSac(c);
      await c.setup('issuer_sell_offer', await c.chain.classic(c.issuer, [Operation.manageSellOffer({ selling: c.asset, buying: Asset.native(), amount: '1000', price: '1' })], [c.issuer]));
      await lock(c);
    },
    async truth(c) {
      await pay(c, [c.issuer]);
      await mint(c, keys(c.issuer));
      await c.attempt('stranger_buys_from_issuer_offer', c.chain.classic(c.holder, [Operation.manageBuyOffer({ selling: Asset.native(), buying: c.asset, buyAmount: '1', price: '1' })], [c.holder]));
    },
  },
  {
    id: 'C16', title: 'C16: master 0, no signers, thresholds 0/0/0, SAC admin = issuer', expectMinted: false, expectAtropos: 'UNKNOWN',
    async run(c) { await trustAndSac(c); await lock(c); },
    async truth(c) {
      await pay(c, [c.issuer]);
      await c.attempt('classic_payment_no_signatures', c.chain.classic(c.issuer, [Operation.payment({ destination: c.holder.publicKey(), asset: c.asset, amount: '1' })], []));
      await mint(c, keys(c.issuer));
    },
  },
  {
    id: 'C17', title: 'issuer merged away (looks burned), later re-created by its key holder', expectMinted: true, expectAtropos: 'MINTABLE',
    async run(c) {
      await trust(c);
      await c.setup('issue_1_before_merge', await c.chain.classic(c.issuer, [Operation.payment({ destination: c.holder.publicKey(), asset: c.asset, amount: '1' })], [c.issuer]));
      await c.setup('merge_issuer', await c.chain.classic(c.issuer, [Operation.accountMerge({ destination: c.ops.publicKey() })], [c.issuer]));
    },
    async truth(c) {
      await c.attempt('recreate_issuer_account', c.chain.classic(c.ops, [Operation.createAccount({ destination: c.issuer.publicKey(), startingBalance: '5' })], [c.ops]));
      await pay(c, [c.issuer], 'classic_payment_from_recreated_issuer');
    },
  },
  {
    id: 'C18', title: 'locked issuer, no SAC; a stranger deploys the SAC after the lock', expectMinted: false, expectAtropos: 'CAPPED', extraKeys: ['stranger'],
    async run(c) {
      await trust(c);
      await c.setup('issue_1_before_lock', await c.chain.classic(c.issuer, [Operation.payment({ destination: c.holder.publicKey(), asset: c.asset, amount: '1' })], [c.issuer]));
      await lock(c);
    },
    async truth(c) {
      await c.attempt('stranger_deploys_sac', c.chain.deploySac(c.extra.stranger!, c.asset));
      await pay(c, [c.issuer]);
      await mint(c, keys(c.issuer, c.extra.stranger!), 'sac_mint_signed_by_issuer_and_stranger');
      await c.attempt('stranger_set_admin_attempt', c.chain.soroban(c.ops, c.chain.setAdminOp(c.sac, c.extra.stranger!.publicKey()), keys(c.extra.stranger!, c.issuer), { forceSubmit: true }));
      await mint(c, keys(c.issuer, c.extra.stranger!), 'sac_mint_after_set_admin_attempt');
    },
  },
  {
    id: 'C19', title: 'locked issuer, SAC admin = another SAC (a contract that never authorizes)', expectMinted: false, expectAtropos: 'UNKNOWN', extraKeys: ['otherIssuer'],
    async run(c) {
      await trustAndSac(c);
      const other = new Asset('ATOTH', c.extra.otherIssuer!.publicKey());
      await c.setup('deploy_other_sac', await c.chain.deploySac(c.ops, other));
      const cid = other.contractId(c.chain.net.passphrase);
      c.contractId = cid;
      await setAdmin(c, cid);
      await lock(c);
    },
    async truth(c) { const cid = c.contractId!; await pay(c, [c.issuer]); await mint(c, new Map<string, Keypair | 'contract'>([[cid, 'contract'], [c.issuer.publicKey(), c.issuer]])); },
  },
  {
    id: 'C20', title: 'master 1, thresholds low 0 / med 2 / high 1 (cannot pay, can re-key)', expectMinted: true, expectAtropos: 'MINTABLE',
    async run(c) { await trustAndSac(c); await c.setup('thresholds_0_2_1', await c.chain.classic(c.issuer, [Operation.setOptions({ lowThreshold: 0, medThreshold: 2, highThreshold: 1 })], [c.issuer])); },
    async truth(c) {
      await pay(c, [c.issuer], 'classic_payment_master_direct');
      await c.attempt('rekey_med_to_0 (HIGH=1 satisfied)', c.chain.classic(c.issuer, [Operation.setOptions({ medThreshold: 0 })], [c.issuer]));
      await pay(c, [c.issuer], 'classic_payment_after_rekey');
    },
  },
  {
    id: 'C21', title: 'P9: issuer grants an SAC allowance (approve) to a spender, then locks', expectMinted: true, expectAtropos: 'MINTABLE', extraKeys: ['spender'],
    async run(c) {
      await trustAndSac(c);
      const latest = (await c.chain.r.getLatestLedger()).sequence;
      await c.setup('issuer_approve_spender', await c.chain.soroban(c.ops, approveOp(c, c.extra.spender!.publicKey(), 1_000_000_000n, latest + 50000), keys(c.issuer)));
      await lock(c);
    },
    async truth(c) {
      await pay(c, [c.issuer]);
      await mint(c, keys(c.issuer));
      await transferFrom(c, c.extra.spender!, 'spender_transfer_from_issuer_after_lock');
    },
  },
  {
    id: 'C22', title: 'P9: issuer allowances revoked (amount 0) or expired before the snapshot, then locked', expectMinted: false, expectAtropos: 'UNKNOWN', extraKeys: ['spender', 'spender2'],
    async run(c) {
      await trustAndSac(c);
      const latest = (await c.chain.r.getLatestLedger()).sequence;
      await c.setup('issuer_approve_spender', await c.chain.soroban(c.ops, approveOp(c, c.extra.spender!.publicKey(), 1_000_000_000n, latest + 50000), keys(c.issuer)));
      await c.setup('issuer_revoke_spender (amount 0)', await c.chain.soroban(c.ops, approveOp(c, c.extra.spender!.publicKey(), 0n, latest), keys(c.issuer)));
      const now = (await c.chain.r.getLatestLedger()).sequence;
      await c.setup('issuer_approve_spender2_short_expiry', await c.chain.soroban(c.ops, approveOp(c, c.extra.spender2!.publicKey(), 1_000_000_000n, now + 4), keys(c.issuer)));
      await lock(c);
      for (let i = 0; i < 60 && (await c.chain.r.getLatestLedger()).sequence <= now + 5; i++) await sleep(1000);
    },
    async truth(c) {
      await pay(c, [c.issuer]);
      await mint(c, keys(c.issuer));
      await transferFrom(c, c.extra.spender!, 'revoked_spender_transfer_from');
      await transferFrom(c, c.extra.spender2!, 'expired_spender2_transfer_from');
    },
  },
];
