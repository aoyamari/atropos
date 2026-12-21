/* eslint-disable @typescript-eslint/no-explicit-any -- decoded XDR unions are walked structurally */
import { Address, Asset, Contract, Keypair, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk/base';
import { sha256 } from '@noble/hashes/sha2.js';
import type { AccountFacts, AdminRef, ContractFacts, Facts, SignerFact } from './types.js';
import { authorityOf } from './weights.js';

/** One raw ledger entry exactly as returned by Soroban RPC getLedgerEntries (or absent). */
export type EntryRole =
  | 'issuer_account'
  | 'sac_instance'
  | 'admin_account'
  | 'admin_contract_instance'
  | 'target_contract_instance'
  | 'issuer_offer'
  | 'network_config' // CONFIG_SETTING_STATE_ARCHIVAL (maxEntryTTL)
  | 'issuer_allowance'; // SAC temporary entry Vec[Symbol("Allowance"), Map{from: issuer, spender}]

export const ENTRY_ROLES: EntryRole[] = ['issuer_account', 'sac_instance', 'admin_account', 'admin_contract_instance', 'target_contract_instance', 'issuer_offer', 'network_config', 'issuer_allowance'];
export const SINGLETON_ROLES: EntryRole[] = ['issuer_account', 'sac_instance', 'target_contract_instance', 'network_config'];

export interface EntryEvidence {
  role: EntryRole;
  key: string; // base64 LedgerKey XDR
  xdr: string | null; // base64 LedgerEntryData XDR, null = not found on any queried RPC
  lastModifiedLedgerSeq: number | null; // RPC-attested metadata (not inside the XDR)
  liveUntilLedgerSeq: number | null; // RPC-attested metadata (not inside the XDR)
  observedAtLedger: number; // RPC latestLedger of the response that produced this
  sources: string[]; // RPC URLs that returned byte-identical results
}

/**
 * One read-only simulation of createStellarAssetContract. Bound to what was simulated: the exact envelope (one
 * createStellarAssetContract op for `asset`), the network passphrase and the RPC that answered. The result itself
 * is RPC-attested (re-run it with `verify --online`).
 */
export interface SimDeployEvidence {
  op: 'createStellarAssetContract';
  rpc: string;
  latestLedger: number;
  ok: boolean;
  error: string | null;
  network: string; // passphrase the simulation was built for
  asset: string; // CODE:ISSUER the simulated op deploys
  envelopeXdr: string; // the simulated transaction envelope
}

export function validSimulationOutcome(ok: unknown, error: unknown): boolean {
  return ok === true ? error === null : ok === false && typeof error === 'string' && error.trim().length > 0;
}

export interface OffersEvidence {
  source: string; // Horizon URL listed
  complete: boolean; // full pagination reached, every page had _embedded.records
  listedIds: string[]; // all offer ids of the issuer (any asset)
  horizonLedger: number | null; // Horizon history_latest_ledger right after listing
  horizonAccount: { lastModifiedLedger: number; subentryCount: number } | null; // Horizon's view of the issuer account
}

/** getEvents scan for approve(from = issuer) on the SAC. Detection aid; complete coverage is rarely possible. */
export interface AllowanceScanEvidence {
  rpc: string;
  startLedger: number;
  endLedger: number; // RPC latestLedger at scan time
  oldestLedger: number; // RPC retention start
  complete: boolean; // pagination exhausted without error
  events: { ledger: number; contractId: string; topic: string[]; value: string }[]; // raw base64 ScVal
}

/**
 * A transaction recorded by `atropos ceremony` (or `check --lock-tx/--deploy-tx`), exactly as RPC getTransaction
 * returned it. Offline, its hash is recomputed from the envelope + network passphrase, its result must be success,
 * and the ledger-entry changes in its meta must show what its role claims.
 */
export type TxRole = 'issuer_lock' | 'sac_deploy';
export const TX_ROLES: TxRole[] = ['issuer_lock', 'sac_deploy'];

export interface TxEvidence {
  role: TxRole;
  hash: string; // hex, = sha256(network id || envelope tagged tx)
  ledger: number; // RPC-attested; must equal lastModifiedLedgerSeq of the entries the tx changed
  envelopeXdr: string;
  resultXdr: string;
  resultMetaXdr: string;
  rpc: string;
}

export interface Evidence {
  entries: EntryEvidence[];
  sacDeploySimulation: SimDeployEvidence[];
  offers: OffersEvidence;
  allowanceScan: AllowanceScanEvidence | null;
  /** Optional (ceremony): the issuer-lock tx and, if any, the SAC-deploy tx. Absent in plain `check` bundles. */
  ceremonyTxs?: TxEvidence[];
}

export type Target =
  | { kind: 'asset'; code: string; issuer: string; contractId: string }
  | { kind: 'contract'; contractId: string };

// ---------------------------------------------------------------- key derivation

export const accountKey = (id: string): string =>
  xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(id).xdrAccountId() })).toXdr('base64');

export const instanceKey = (contractId: string): string => new Contract(contractId).getFootprint().toXdr('base64');

export const offerKey = (seller: string, offerId: string): string =>
  xdr.LedgerKey.offer(new xdr.LedgerKeyOffer({ sellerId: Keypair.fromPublicKey(seller).xdrAccountId(), offerId: BigInt(offerId) } as any)).toXdr('base64');

export const sacContractId = (code: string, issuer: string, passphrase: string): string => new Asset(code, issuer).contractId(passphrase);

export const stateArchivalConfigKey = (): string =>
  xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival } as any)).toXdr('base64');

export const allowanceKey = (sac: string, from: string, spender: string): string =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(sac).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol('Allowance'),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('from'), val: Address.fromString(from).toScVal() } as any),
          new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('spender'), val: Address.fromString(spender).toScVal() } as any),
        ]),
      ]),
      durability: xdr.ContractDataDurability.temporary,
    } as any),
  ).toXdr('base64');

/** base64 ScVal Symbol("approve"), used as getEvents topic filter. */
export const APPROVE_TOPIC = (): string => xdr.ScVal.scvSymbol('approve').toXdr('base64');

/** Recompute the LedgerKey of a LedgerEntryData, so evidence cannot be swapped under a different key. */
export function keyOfEntryData(dataB64: string): string {
  const d: any = xdr.LedgerEntryData.fromXdr(dataB64, 'base64');
  switch (d.type) {
    case 'account':
      return accountKey(StrKey.encodeEd25519PublicKey(d.account.accountId.ed25519.value));
    case 'offer':
      return offerKey(StrKey.encodeEd25519PublicKey(d.offer.sellerId.ed25519.value), d.offer.offerId.toString());
    case 'contractData': {
      const cd = d.contractData;
      return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: cd.contract, key: cd.key, durability: cd.durability } as any)).toXdr('base64');
    }
    case 'configSetting':
      if (d.configSetting.type !== 'configSettingStateArchival') throw new Error(`unexpected config setting ${d.configSetting.type}`);
      return stateArchivalConfigKey();
    default:
      throw new Error(`unexpected ledger entry type ${d.type}`);
  }
}

// ---------------------------------------------------------------- decoders

export function decodeAccount(id: string, e: EntryEvidence | undefined): AccountFacts {
  if (!e || e.xdr === null) return { id, exists: false, thresholds: { master: 0, low: 0, med: 0, high: 0 }, signers: [], numSubEntries: 0 };
  const d: any = xdr.LedgerEntryData.fromXdr(e.xdr, 'base64');
  if (d.type !== 'account') throw new Error('expected account entry');
  const a = d.account;
  const t: Uint8Array = a.thresholds.value;
  const signers: SignerFact[] = a.signers.map((s: any): SignerFact => {
    const k = s.key;
    switch (k.type) {
      case 'signerKeyTypeEd25519':
        return { kind: 'ed25519', key: StrKey.encodeEd25519PublicKey(k.ed25519.value), weight: s.weight };
      case 'signerKeyTypePreAuthTx':
        return { kind: 'preAuthTx', key: StrKey.encodePreAuthTx(k.preAuthTx.value), weight: s.weight };
      case 'signerKeyTypeHashX':
        return { kind: 'hashX', key: StrKey.encodeSha256Hash(k.hashX.value), weight: s.weight };
      case 'signerKeyTypeEd25519SignedPayload': {
        const sp = k.ed25519SignedPayload;
        return { kind: 'signedPayload', key: StrKey.encodeEd25519PublicKey(sp.ed25519.value), weight: s.weight };
      }
      default:
        // Unknown future signer type: count it as strong (fail towards "not capped").
        return { kind: 'ed25519', key: `unknown:${String(k.type)}`, weight: s.weight };
    }
  });
  return {
    id,
    exists: true,
    thresholds: { master: t[0] ?? 0, low: t[1] ?? 0, med: t[2] ?? 0, high: t[3] ?? 0 },
    signers,
    numSubEntries: Number(a.numSubEntries),
  };
}

function symOf(v: any): string | undefined {
  return v?.type === 'scvSymbol' ? v.sym.toString() : undefined;
}

export interface InstanceInfo {
  isStellarAsset: boolean;
  admin: AdminRef;
  asset?: { code: string; issuer: string };
}

export function decodeInstance(dataB64: string): InstanceInfo {
  const d: any = xdr.LedgerEntryData.fromXdr(dataB64, 'base64');
  if (d.type !== 'contractData' || d.contractData.val.type !== 'scvContractInstance') throw new Error('expected contract instance entry');
  const inst = d.contractData.val.instance;
  const isStellarAsset = inst.executable.type === 'contractExecutableStellarAsset';
  const storage: any[] = inst.storage ?? [];
  let admin: AdminRef = { kind: 'missing' };
  let asset: { code: string; issuer: string } | undefined;
  for (const ent of storage) {
    const k = ent.key;
    if (k.type !== 'scvVec' || !k.vec || k.vec.length !== 1) continue;
    const name = symOf(k.vec[0]);
    if (name === 'Admin' && ent.val.type === 'scvAddress') {
      const addr = ent.val.address;
      const s = Address.fromScAddress(addr).toString();
      admin = addr.type === 'scAddressTypeAccount' ? { kind: 'account', id: s } : addr.type === 'scAddressTypeContract' ? { kind: 'contract', id: s } : { kind: 'other', id: s };
    } else if (name === 'AssetInfo' && ent.val.type === 'scvVec' && ent.val.vec?.length === 2) {
      const m: any[] = ent.val.vec[1].map ?? [];
      let code: string | undefined;
      let issuer: string | undefined;
      for (const me of m) {
        const mk = symOf(me.key);
        if (mk === 'asset_code' && me.val.type === 'scvString') code = new TextDecoder().decode(me.val.str.bytes ?? me.val.str).replace(/\0+$/, '');
        if (mk === 'issuer' && me.val.type === 'scvBytes') issuer = StrKey.encodeEd25519PublicKey(me.val.bytes.value ?? me.val.bytes);
      }
      if (code && issuer) asset = { code, issuer };
    }
  }
  return asset ? { isStellarAsset, admin, asset } : { isStellarAsset, admin };
}

export function decodeOffer(dataB64: string): { seller: string; offerId: string; selling: { code: string; issuer: string } | 'native'; amount: string } {
  const d: any = xdr.LedgerEntryData.fromXdr(dataB64, 'base64');
  if (d.type !== 'offer') throw new Error('expected offer entry');
  const o = d.offer;
  const sell = Asset.fromOperation(o.selling);
  return {
    seller: StrKey.encodeEd25519PublicKey(o.sellerId.ed25519.value),
    offerId: o.offerId.toString(),
    selling: sell.isNative() ? 'native' : { code: sell.getCode(), issuer: sell.getIssuer() ?? '' },
    amount: o.amount.toString(),
  };
}


// ---------------------------------------------------------------- transactions (ceremony)

export interface EntryChange {
  type: 'created' | 'updated' | 'restored' | 'removed' | 'state';
  key: string; // base64 LedgerKey
  data: string | null; // base64 LedgerEntryData (null for removed)
  lastModifiedLedgerSeq: number | null;
}

function decodeChanges(list: any[]): EntryChange[] {
  const out: EntryChange[] = [];
  for (const c of list) {
    const t: string = c.type;
    if (t === 'ledgerEntryRemoved') {
      out.push({ type: 'removed', key: c.removed.toXDR('base64'), data: null, lastModifiedLedgerSeq: null });
      continue;
    }
    const arm2 = t === 'ledgerEntryCreated' ? c.created : t === 'ledgerEntryUpdated' ? c.updated : t === 'ledgerEntryRestored' ? c.restored : t === 'ledgerEntryState' ? c.state : undefined;
    if (!arm2) continue;
    const data: string = arm2.data.toXDR('base64');
    const kind = t === 'ledgerEntryCreated' ? 'created' : t === 'ledgerEntryUpdated' ? 'updated' : t === 'ledgerEntryRestored' ? 'restored' : 'state';
    let key: string;
    try {
      key = keyOfEntryData(data);
    } catch {
      continue; // entry types Atropos never needs (trustlines, ttl, ...)
    }
    out.push({ type: kind, key, data, lastModifiedLedgerSeq: Number(arm2.lastModifiedLedgerSeq) });
  }
  return out;
}

/** Ledger-entry changes of a TransactionMeta (v1..v4), split as applied: before the ops, per op, after. */
export function metaParts(metaB64: string) {
  return splitMeta(xdr.TransactionMeta.fromXDR(metaB64, 'base64'));
}

function splitMeta(m: xdr.TransactionMeta) {
  const arm: any = m.value;
  if (!arm || typeof arm !== 'object' || !Array.isArray(arm.operations)) throw new Error('unsupported TransactionMeta');
  return {
    before: decodeChanges(Array.isArray(arm.txChangesBefore) ? arm.txChangesBefore : []),
    ops: (arm.operations as any[]).map((op) => decodeChanges(Array.isArray(op?.changes) ? op.changes : [])),
    after: decodeChanges(Array.isArray(arm.txChangesAfter) ? arm.txChangesAfter : []),
  };
}

/** Every ledger-entry change in a TransactionMeta, in apply order. */
export function metaChanges(metaB64: string): EntryChange[] {
  const p = metaParts(metaB64);
  return [...p.before, ...p.ops.flat(), ...p.after];
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function txHashHex(envelopeB64: string, passphrase: string): string {
  return hex(TransactionBuilder.fromXDR(envelopeB64, passphrase).hash());
}

export function txSucceeded(resultB64: string): boolean {
  const r: any = xdr.TransactionResult.fromXDR(resultB64, 'base64');
  const t = r?.result?.type;
  return t === 'txSuccess' || t === 'txFeeBumpInnerSuccess';
}

/** The asset a createStellarAssetContract host function deploys, or null if the op is anything else. */
export function createSacAsset(op: any): string | null {
  if (op?.type !== 'invokeHostFunction') return null;
  const f = op.func;
  const arm = f?.type === 'hostFunctionTypeCreateContract' ? f.createContract : f?.type === 'hostFunctionTypeCreateContractV2' ? f.createContractV2 : undefined;
  const pre = arm?.contractIdPreimage;
  if (pre?.type !== 'contractIdPreimageFromAsset') return null;
  if (arm.executable?.type !== 'contractExecutableStellarAsset') return null;
  const a = Asset.fromOperation(pre.fromAsset);
  return a.isNative() ? 'native' : `${a.getCode()}:${a.getIssuer()}`;
}

export interface CeremonyCheck {
  lockLedger: number | null; // ledger where the issuer entry became unable to authorize (from tx meta)
  deployLedger: number | null; // ledger where the SAC instance entry was CREATED (from tx meta)
  errors: string[];
}

/**
 * Validate ceremony transactions. A fully locked account (no signer weight can reach max(MED,1) or max(HIGH,1))
 * can never change its own signers or thresholds again, so "locked in the post-state of tx L" means locked at
 * every ledger >= L. If the SAC instance was created at D > L, no approve(from = issuer) was ever authorizable.
 *
 * The envelope is bound to the recorded hash (sha256 with the network id). The result and meta are NOT covered by
 * that hash, so they are cross-checked against the envelope: the fee/sequence change before the ops must bump the
 * envelope's source to the envelope's sequence number, the op results must match the envelope's ops one by one, and
 * the claimed effect must appear in the meta of the very op that causes it (a setOptions by the issuer that locks
 * it; a createStellarAssetContract of the target asset that creates the target SAC instance). A result/meta pair
 * from another transaction therefore fails. The meta's historical origin is still RPC-attested.
 */
export function checkCeremonyTxs(passphrase: string, pinLedger: number, issuer: string, contractId: string, txs: TxEvidence[], asset?: { code: string; issuer: string }): CeremonyCheck {
  const errors: string[] = [];
  let lockLedger: number | null = null;
  let deployLedger: number | null = null;
  for (const r of TX_ROLES) if (txs.filter((t) => t.role === r).length > 1) errors.push(`ceremony tx role ${r} appears more than once`);
  const hashes = txs.map((t) => t.hash);
  if (new Set(hashes).size !== hashes.length) errors.push('ceremony txs reuse the same transaction hash');
  for (const t of txs) {
    const tag = `ceremony ${t.role} tx ${String(t.hash).slice(0, 8)}`;
    if (!TX_ROLES.includes(t.role)) {
      errors.push(`unknown ceremony tx role ${String(t.role)}`);
      continue;
    }
    try {
      const env: any = TransactionBuilder.fromXDR(t.envelopeXdr, passphrase);
      if (env.innerTransaction) {
        errors.push(`${tag}: fee-bump envelopes are not supported`);
        continue;
      }
      if (hex(env.hash()) !== t.hash) {
        errors.push(`${tag}: hash does not match envelope on this network`);
        continue;
      }
      const res: any = xdr.TransactionResult.fromXDR(t.resultXdr, 'base64');
      if (res?.result?.type !== 'txSuccess') {
        errors.push(`${tag}: transaction did not succeed`);
        continue;
      }
      if (t.ledger > pinLedger) errors.push(`${tag}: ledger ${t.ledger} > pin ${pinLedger}`);
      const ops: any[] = env.operations;
      const opResults: any[] = res.result.results ?? [];
      if (opResults.length !== ops.length || opResults.some((r, i) => r?.type !== 'opInner' || r.tr?.type !== ops[i].type)) {
        errors.push(`${tag}: result does not match the envelope's operations`);
        continue;
      }
      // opInner also wraps failures. Check the selected result union for every op, not just txSuccess.
      if (opResults.some((r) => !r.tr.value?.type?.endsWith('Success'))) {
        errors.push(`${tag}: operation did not succeed`);
        continue;
      }
      const rawMeta = xdr.TransactionMeta.fromXDR(t.resultMetaXdr, 'base64');
      const meta = splitMeta(rawMeta);
      if (meta.ops.length !== ops.length) {
        errors.push(`${tag}: meta does not match the envelope's operations`);
        continue;
      }
      const srcKey = accountKey(env.source);
      const seqBump = meta.before.find((c) => c.key === srcKey && c.type === 'updated' && c.data);
      const seqOk = !!seqBump && (xdr.LedgerEntryData.fromXDR(seqBump.data!, 'base64') as any).account.seqNum.toString() === String(env.sequence);
      if (!seqOk) {
        errors.push(`${tag}: meta does not bump the envelope source to its sequence number (meta from another tx)`);
        continue;
      }
      if (t.role === 'issuer_lock') {
        const k = accountKey(issuer);
        let found = false;
        ops.forEach((op, i) => {
          if (op.type !== 'setOptions' || (op.source ?? env.source) !== issuer) return;
          const post = meta.ops[i]!.filter((c) => c.key === k && (c.type === 'updated' || c.type === 'created')).pop();
          if (!post?.data || post.lastModifiedLedgerSeq !== t.ledger) return;
          const acc = decodeAccount(issuer, { role: 'issuer_account', key: k, xdr: post.data, lastModifiedLedgerSeq: t.ledger, liveUntilLedgerSeq: null, observedAtLedger: t.ledger, sources: [] });
          if (authorityOf(acc).authority === 'no') found = true;
        });
        // The lock must also be the issuer's final state in this tx.
        const last = [...meta.ops.flat(), ...meta.after].filter((c) => c.key === k && (c.type === 'updated' || c.type === 'created')).pop();
        const lastLocked = !!last?.data && authorityOf(decodeAccount(issuer, { role: 'issuer_account', key: k, xdr: last.data, lastModifiedLedgerSeq: t.ledger, liveUntilLedgerSeq: null, observedAtLedger: t.ledger, sources: [] })).authority === 'no';
        if (!found || !lastLocked) errors.push(`${tag}: no setOptions by the issuer whose meta leaves the issuer unable to authorize at ledger ${t.ledger}`);
        else lockLedger = t.ledger;
      } else {
        const k = instanceKey(contractId);
        const want = asset ? `${asset.code}:${asset.issuer}` : null;
        let found = false;
        const errorsBeforeDeploy = errors.length;
        ops.forEach((op, i) => {
          const a = createSacAsset(op);
          if (!a || (want !== null && a !== want)) return;
          const created = meta.ops[i]!.find((c) => c.key === k && c.type === 'created');
          if (!created?.data || created.lastModifiedLedgerSeq !== t.ledger || !decodeInstance(created.data).isStellarAsset) return;
          // v3 records Soroban events at transaction level; v4 records them on the operation.
          const v3 = rawMeta.type === 'v3' ? rawMeta.v3.sorobanMeta : undefined;
          const v4 = rawMeta.type === 'v4' ? rawMeta.v4 : undefined;
          const returnValue = v4?.sorobanMeta?.returnValue ?? v3?.returnValue;
          const events = v4?.operations[i]?.events ?? v3?.events;
          if (!returnValue || addr(returnValue) !== contractId || !events) {
            errors.push(`${tag}: deploy result requires the target SAC return address and contract events in meta`);
            return;
          }
          const preimage = new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events });
          const success = opResults[i].tr.invokeHostFunctionResult.success;
          if (hex(sha256(preimage.toXDR())) !== hex(success.value)) {
            errors.push(`${tag}: deploy result does not match the return value and events in meta`);
            return;
          }
          found = true;
        });
        if (errors.length === errorsBeforeDeploy) {
          if (!found) errors.push(`${tag}: no createStellarAssetContract of the target asset whose meta CREATES the SAC instance at ledger ${t.ledger}`);
          else deployLedger = t.ledger;
        }
      }
    } catch (err) {
      errors.push(`${tag}: undecodable (${(err as Error).message})`);
    }
  }
  return { lockLedger, deployLedger, errors };
}

/** Check that a recorded deploy simulation is what it claims to be: one createStellarAssetContract of `asset`. */
export function checkSimEnvelope(passphrase: string, sim: SimDeployEvidence, asset: { code: string; issuer: string }): string | null {
  const want = `${asset.code}:${asset.issuer}`;
  if (sim.network !== passphrase) return 'deploy simulation was built for another network';
  if (sim.asset !== want) return `deploy simulation is for ${sim.asset}, not ${want}`;
  try {
    const env: any = TransactionBuilder.fromXDR(sim.envelopeXdr, passphrase);
    if (env.innerTransaction || env.operations.length !== 1 || createSacAsset(env.operations[0]) !== want) return 'deploy simulation envelope is not a single createStellarAssetContract of the target asset';
  } catch (err) {
    return `deploy simulation envelope undecodable (${(err as Error).message})`;
  }
  return null;
}

// ---------------------------------------------------------------- evidence -> facts

export interface FactsResult {
  facts: Facts;
  integrityErrors: string[];
}

/**
 * Turn raw evidence into Facts. Pure. Also checks that every entry's key is derivable from the
 * target (so evidence for a different asset/account cannot be substituted) and that each XDR
 * actually belongs to the key it is filed under.
 */
export function decodeMaxEntryTTL(dataB64: string): number {
  const d: any = xdr.LedgerEntryData.fromXdr(dataB64, 'base64');
  if (d.type !== 'configSetting' || d.configSetting.type !== 'configSettingStateArchival') throw new Error('expected state archival config entry');
  return Number(d.configSetting.stateArchivalSettings.maxEntryTtl);
}

/** Decode an SAC allowance entry value: struct { amount: i128, live_until_ledger: u32 } stored as an ScMap. */
export function decodeAllowance(dataB64: string): { amount: bigint; liveUntil: number } {
  const d: any = xdr.LedgerEntryData.fromXdr(dataB64, 'base64');
  if (d.type !== 'contractData' || d.contractData.val.type !== 'scvMap') throw new Error('expected allowance map');
  let amount: bigint | undefined;
  let liveUntil: number | undefined;
  for (const me of d.contractData.val.map ?? []) {
    const k = symOf(me.key);
    if (k === 'amount' && me.val.type === 'scvI128') amount = (BigInt(me.val.i128.hi) << 64n) | BigInt.asUintN(64, BigInt(me.val.i128.lo));
    if (k === 'live_until_ledger' && me.val.type === 'scvU32') liveUntil = Number(me.val.u32);
  }
  if (amount === undefined || liveUntil === undefined) throw new Error('allowance entry missing fields');
  return { amount, liveUntil };
}

const addr = (v: any): string | undefined => (v?.type === 'scvAddress' ? Address.fromScAddress(v.address).toString() : undefined);

export interface FactsResult {
  facts: Facts;
  integrityErrors: string[];
}

/**
 * Turn raw evidence into Facts. Pure. Also checks that every entry's key is derivable from the
 * target (so evidence for a different asset/account cannot be substituted), that each XDR belongs to
 * the key it is filed under, that nothing was observed after the pin, and that singleton roles and
 * ledger keys are unique. Any problem is returned in integrityErrors AND copied into facts.evidenceErrors,
 * which makes the verdict fail closed (UNKNOWN).
 */
/** Mainnet evidence must come from at least this many distinct RPCs that returned byte-identical data. */
export const MAINNET_RPC_QUORUM = 2;

export function factsFromEvidence(network: { name: string; passphrase: string }, pinLedger: number, target: Target, ev: Evidence, pinRpcs?: string[]): FactsResult {
  const errs: string[] = [];
  const quorum = network.name === 'mainnet' ? MAINNET_RPC_QUORUM : 1;
  const knownRpc = (u: string) => !pinRpcs || pinRpcs.includes(u);
  const byRole = (role: EntryRole) => ev.entries.filter((e) => e.role === role);
  const seenKeys = new Set<string>();
  for (const e of ev.entries) {
    if (!ENTRY_ROLES.includes(e.role)) errs.push(`unknown evidence role ${String(e.role)}`);
    if (seenKeys.has(e.key)) errs.push(`${e.role}: duplicate ledger key`);
    seenKeys.add(e.key);
    if (e.xdr !== null) {
      try {
        if (keyOfEntryData(e.xdr) !== e.key) errs.push(`${e.role}: XDR does not match its ledger key`);
      } catch (err) {
        errs.push(`${e.role}: undecodable XDR (${(err as Error).message})`);
      }
    }
    if (e.observedAtLedger > pinLedger) errs.push(`${e.role}: observed at ledger ${e.observedAtLedger} > pin ${pinLedger}`);
    if (e.lastModifiedLedgerSeq !== null && e.lastModifiedLedgerSeq > e.observedAtLedger) errs.push(`${e.role}: lastModified after observation`);
    const srcs = Array.isArray(e.sources) ? new Set(e.sources) : new Set<string>();
    if (srcs.size < quorum) errs.push(`${e.role}: ${srcs.size} RPC source(s), ${network.name} needs ${quorum} that agree`);
    if ([...srcs].some((u) => !knownRpc(u))) errs.push(`${e.role}: source RPC not listed in pin.rpcs`);
  }
  for (const r of SINGLETON_ROLES) if (byRole(r).length > 1) errs.push(`role ${r} appears ${byRole(r).length} times`);
  for (const sim of ev.sacDeploySimulation) {
    if (!validSimulationOutcome(sim.ok, sim.error)) errs.push('deploy simulation has inconsistent ok/error fields');
    if (sim.latestLedger > pinLedger) errs.push(`deploy simulation at ledger ${sim.latestLedger} > pin ${pinLedger}`);
    if (!knownRpc(sim.rpc)) errs.push('deploy simulation RPC not listed in pin.rpcs');
  }
  if (ev.allowanceScan && ev.allowanceScan.endLedger > pinLedger) errs.push(`allowance scan ends at ${ev.allowanceScan.endLedger} > pin ${pinLedger}`);

  // Resolve the asset (for a C target, from the SAC's own AssetInfo).
  let asset: { code: string; issuer: string } | undefined;
  let contractId: string;
  let targetContract: ContractFacts | undefined;
  if (target.kind === 'asset') {
    asset = { code: target.code, issuer: target.issuer };
    contractId = target.contractId;
    if (sacContractId(target.code, target.issuer, network.passphrase) !== target.contractId) errs.push('target.contractId is not the SAC id of target asset on this network');
  } else {
    contractId = target.contractId;
    const tc = byRole('target_contract_instance')[0];
    if (!tc) errs.push('missing target_contract_instance evidence');
    else if (tc.key !== instanceKey(contractId)) errs.push('target_contract_instance key mismatch');
    if (tc && tc.xdr) {
      const info = decodeInstance(tc.xdr);
      targetContract = { id: contractId, exists: true, isStellarAsset: info.isStellarAsset };
      if (info.isStellarAsset && info.asset) {
        asset = info.asset;
        if (sacContractId(info.asset.code, info.asset.issuer, network.passphrase) !== contractId) errs.push('SAC AssetInfo does not hash to this contract id');
      }
    } else targetContract = { id: contractId, exists: false, isStellarAsset: false };
  }

  const facts: Facts = {
    network: network.name,
    pinLedger,
    target: target.kind === 'asset' ? { ...target } : asset ? { kind: 'contract', contractId, asset } : { kind: 'contract', contractId },
    offers: { complete: false, issuerSellingOfferIds: [] },
  };
  if (targetContract) facts.targetContract = targetContract;
  const done = () => {
    if (errs.length) facts.evidenceErrors = [...errs];
    return { facts, integrityErrors: errs };
  };
  if (!asset) {
    facts.offers = { complete: true, issuerSellingOfferIds: [] };
    return done();
  }

  // Issuer
  const ie = byRole('issuer_account')[0];
  if (!ie) errs.push('missing issuer_account evidence');
  else if (ie.key !== accountKey(asset.issuer)) errs.push('issuer_account key is not the target issuer');
  else facts.issuer = decodeAccount(asset.issuer, ie);

  // SAC instance. TTL is judged against the PIN ledger: an entry whose liveUntil is before the pin is archived at the pin.
  const se = byRole('sac_instance')[0] ?? (target.kind === 'contract' ? byRole('target_contract_instance')[0] : undefined);
  if (!se) errs.push('missing sac_instance evidence');
  else if (se.key !== instanceKey(contractId)) errs.push('sac_instance key is not the SAC of the target asset');
  else if (se.xdr !== null) {
    if (ev.sacDeploySimulation.length) errs.push('conflicting evidence: SAC instance present but deploy simulations recorded');
    const info = decodeInstance(se.xdr);
    if (!info.isStellarAsset) errs.push('SAC instance is not a stellar_asset executable');
    const archived = se.liveUntilLedgerSeq === null || se.liveUntilLedgerSeq < pinLedger;
    facts.sac = { state: archived ? 'archived' : 'live', admin: info.admin };
  } else {
    const sims = ev.sacDeploySimulation;
    // Each simulation must be bound to this network and this asset (its own envelope), or it proves nothing.
    for (const sim of sims) {
      const bad = sim.op === 'createStellarAssetContract' ? checkSimEnvelope(network.passphrase, sim, asset) : `unknown simulation op ${String(sim.op)}`;
      if (bad) errs.push(bad);
    }
    // RPCs answering differently about the same deploy is conflicting evidence, not "unproven".
    if (sims.some((x) => x.ok) && sims.some((x) => !x.ok && !String(x.error ?? '').startsWith('rpc:'))) errs.push('conflicting evidence: deploy simulations disagree across RPCs');
    // "never deployed" is proven only if EVERY recorded simulation succeeded (deploy would not collide with a
    // live or hot-archived instance) at a ledger between the absent observation and the pin, from enough RPCs.
    const okRpcs = new Set(sims.filter((x) => x.ok).map((x) => x.rpc));
    const proven = sims.length > 0 && okRpcs.size >= quorum && sims.every((x) => x.ok && x.latestLedger >= se.observedAtLedger && x.latestLedger <= pinLedger);
    facts.sac = { state: proven ? 'absent_proven' : 'absent_unproven' };
  }

  // Admin evidence
  const admin = facts.sac?.admin;
  if (admin?.kind === 'account' && admin.id !== asset.issuer) {
    const ae = byRole('admin_account').find((e) => e.key === accountKey(admin.id));
    if (ae) facts.adminAccount = decodeAccount(admin.id, ae);
  } else if (admin?.kind === 'contract') {
    const ce = byRole('admin_contract_instance').find((e) => e.key === instanceKey(admin.id));
    if (ce) facts.adminContract = { id: admin.id, exists: ce.xdr !== null, isStellarAsset: ce.xdr ? decodeInstance(ce.xdr).isStellarAsset : false };
  }

  // ---- Offers (P6). Horizon lists them (no RPC method can); each listed offer is backed by its ledger entry.
  const selling: string[] = [];
  let missingOfferEntries = 0;
  const offerEntries = byRole('issuer_offer');
  for (const e of offerEntries) if (!ev.offers.listedIds.some((id) => offerKey(asset.issuer, id) === e.key)) errs.push('issuer_offer entry not in Horizon listing');
  for (const id of ev.offers.listedIds) {
    const oe = offerEntries.find((e) => e.key === offerKey(asset.issuer, id));
    // A listed ID with no XDR is unresolved, not proof of a fill or cancellation.
    if (!oe || oe.xdr === null) {
      missingOfferEntries++;
      continue;
    }
    const o = decodeOffer(oe.xdr);
    if (o.seller !== asset.issuer) errs.push(`offer ${id} seller mismatch`);
    if (o.selling !== 'native' && o.selling.code === asset.code && o.selling.issuer === asset.issuer) selling.push(o.offerId);
  }
  // RPC-proven shortcuts: no account => no offers (merge needs 0 subentries); no subentries besides signers => no offers.
  const iss = facts.issuer;
  const provablyNoOffers = !!iss && (!iss.exists || iss.numSubEntries === iss.signers.length);
  // Otherwise trust the Horizon list only if it is complete AND Horizon's view of the issuer account is the same
  // version RPC pinned (same lastModified and subentry count; any offer create/delete modifies the account).
  const ho = ev.offers;
  const horizonFresh =
    !!iss && !!ie && ho.horizonAccount !== null && ho.horizonLedger !== null && ho.horizonLedger >= ie.observedAtLedger &&
    ho.horizonAccount.lastModifiedLedger === ie.lastModifiedLedgerSeq && ho.horizonAccount.subentryCount === iss.numSubEntries &&
    ho.listedIds.length <= iss.numSubEntries - iss.signers.length;
  facts.offers = { complete: missingOfferEntries === 0 && (provablyNoOffers || (ho.complete && horizonFresh)), issuerSellingOfferIds: selling };

  // ---- Allowances (P9)
  const cfg = byRole('network_config')[0];
  let maxEntryTTL: number | null = null;
  if (cfg) {
    if (cfg.key !== stateArchivalConfigKey()) errs.push('network_config key is not CONFIG_SETTING_STATE_ARCHIVAL');
    else if (cfg.xdr) maxEntryTTL = decodeMaxEntryTTL(cfg.xdr);
  }
  const scan = ev.allowanceScan;
  const spenders = new Set<string>();
  const lastApprove = new Map<string, number>(); // spender -> ledger of its latest approve event
  if (facts.sac?.state === 'absent_proven' && (scan !== null || byRole('issuer_allowance').length > 0)) errs.push('conflicting evidence: allowance evidence for a SAC proven never deployed');
  if (scan) {
    if (scan.startLedger < scan.oldestLedger) errs.push('allowance scan starts before RPC retention');
    if (scan.endLedger < scan.startLedger) errs.push('allowance scan window is empty or reversed');
    if (!knownRpc(scan.rpc)) errs.push('allowance scan RPC not listed in pin.rpcs');
    for (const e of scan.events) {
      if (e.contractId !== contractId) {
        errs.push('approve event from another contract');
        continue;
      }
      if (e.ledger < scan.startLedger || e.ledger > scan.endLedger) errs.push(`approve event at ledger ${e.ledger} outside the scanned window ${scan.startLedger}..${scan.endLedger}`);
      try {
        const t = e.topic.map((x) => xdr.ScVal.fromXdr(x, 'base64') as any);
        if (symOf(t[0]) !== 'approve') {
          errs.push('event in the approve scan is not an approve event');
          continue;
        }
        if (addr(t[1]) !== asset.issuer) {
          errs.push('approve event with from != issuer (the scan filters on from = issuer)');
          continue;
        }
        const sp = addr(t[2]);
        if (!sp) {
          errs.push('approve event without a spender address');
          continue;
        }
        spenders.add(sp);
        lastApprove.set(sp, Math.max(lastApprove.get(sp) ?? 0, e.ledger));
      } catch {
        errs.push('undecodable approve event');
      }
    }
  }
  const liveSpenders: { spender: string; amount: string; liveUntil: number }[] = [];
  const unreadSpenders: string[] = [];
  const allowanceEntries = byRole('issuer_allowance');
  for (const e of allowanceEntries) if (![...spenders].some((sp) => allowanceKey(contractId, asset.issuer, sp) === e.key)) errs.push('issuer_allowance entry for a spender not seen in events');
  for (const sp of spenders) {
    const ae = allowanceEntries.find((e) => e.key === allowanceKey(contractId, asset.issuer, sp));
    if (!ae) {
      unreadSpenders.push(sp);
      continue;
    }
    // The allowance must be read after its latest approve, or the read says nothing about the current allowance.
    if (ae.observedAtLedger < (lastApprove.get(sp) ?? 0)) {
      errs.push(`issuer_allowance for ${sp.slice(0, 6)}… read at ledger ${ae.observedAtLedger}, before its approve at ${lastApprove.get(sp)}`);
      continue;
    }
    if (ae.xdr === null) continue; // entry gone (expired and evicted) at observation
    if (ae.liveUntilLedgerSeq === null) {
      errs.push(`issuer_allowance for ${sp.slice(0, 6)}… has no TTL (liveUntilLedgerSeq)`);
      continue;
    }
    if (ae.liveUntilLedgerSeq < pinLedger) continue; // expired at pin
    const v = decodeAllowance(ae.xdr);
    if (v.amount > 0n && v.liveUntil >= pinLedger) liveSpenders.push({ spender: sp, amount: v.amount.toString(), liveUntil: v.liveUntil });
  }
  let sacCreatedAfterLock: { lockLedger: number; deployLedger: number } | null = null;
  if (ev.ceremonyTxs && ev.ceremonyTxs.length) {
    const cc = checkCeremonyTxs(network.passphrase, pinLedger, asset.issuer, contractId, ev.ceremonyTxs, asset);
    errs.push(...cc.errors);
    if (!cc.errors.length && cc.lockLedger !== null && cc.deployLedger !== null && cc.lockLedger < cc.deployLedger) sacCreatedAfterLock = { lockLedger: cc.lockLedger, deployLedger: cc.deployLedger };
  }
  facts.allowances = {
    maxEntryTTL,
    lockUpperBound: ie?.lastModifiedLedgerSeq ?? null,
    eventWindow: scan && scan.complete ? { from: scan.startLedger, to: scan.endLedger } : null,
    liveSpenders,
    unreadSpenders,
    ...(sacCreatedAfterLock ? { sacCreatedAfterLock } : {}),
  };
  return done();
}
