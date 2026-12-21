/* eslint-disable @typescript-eslint/no-explicit-any -- decoded XDR unions are walked structurally */
import { Address, Asset, Contract, Keypair, StrKey, xdr } from '@stellar/stellar-sdk/base';
import type { AccountFacts, AdminRef, ContractFacts, Facts, SignerFact } from './types.js';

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

export interface SimDeployEvidence {
  op: 'createStellarAssetContract';
  rpc: string;
  latestLedger: number;
  ok: boolean;
  error: string | null;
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

export interface Evidence {
  entries: EntryEvidence[];
  sacDeploySimulation: SimDeployEvidence[];
  offers: OffersEvidence;
  allowanceScan: AllowanceScanEvidence | null;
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
export function factsFromEvidence(network: { name: string; passphrase: string }, pinLedger: number, target: Target, ev: Evidence): FactsResult {
  const errs: string[] = [];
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
  }
  for (const r of SINGLETON_ROLES) if (byRole(r).length > 1) errs.push(`role ${r} appears ${byRole(r).length} times`);
  for (const sim of ev.sacDeploySimulation) if (sim.latestLedger > pinLedger) errs.push(`deploy simulation at ledger ${sim.latestLedger} > pin ${pinLedger}`);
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
    const info = decodeInstance(se.xdr);
    if (!info.isStellarAsset) errs.push('SAC instance is not a stellar_asset executable');
    const archived = se.liveUntilLedgerSeq === null || se.liveUntilLedgerSeq < pinLedger;
    facts.sac = { state: archived ? 'archived' : 'live', admin: info.admin };
  } else {
    const sims = ev.sacDeploySimulation.filter((s) => s.op === 'createStellarAssetContract');
    // "never deployed" is proven only if EVERY recorded simulation succeeded (deploy would not collide with a
    // live or hot-archived instance) at a ledger between the absent observation and the pin.
    const proven = sims.length > 0 && sims.every((s) => s.ok && s.latestLedger >= se.observedAtLedger && s.latestLedger <= pinLedger);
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
    if (!oe) {
      missingOfferEntries++;
      continue;
    }
    if (oe.xdr === null) continue; // listed by Horizon but gone (filled/cancelled) at observation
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
  facts.offers = { complete: provablyNoOffers || (ho.complete && horizonFresh && missingOfferEntries === 0), issuerSellingOfferIds: selling };

  // ---- Allowances (P9)
  const cfg = byRole('network_config')[0];
  let maxEntryTTL: number | null = null;
  if (cfg) {
    if (cfg.key !== stateArchivalConfigKey()) errs.push('network_config key is not CONFIG_SETTING_STATE_ARCHIVAL');
    else if (cfg.xdr) maxEntryTTL = decodeMaxEntryTTL(cfg.xdr);
  }
  const scan = ev.allowanceScan;
  const spenders = new Set<string>();
  if (scan) {
    if (scan.startLedger < scan.oldestLedger) errs.push('allowance scan starts before RPC retention');
    for (const e of scan.events) {
      if (e.contractId !== contractId) {
        errs.push('approve event from another contract');
        continue;
      }
      try {
        const t = e.topic.map((x) => xdr.ScVal.fromXdr(x, 'base64') as any);
        if (symOf(t[0]) !== 'approve' || addr(t[1]) !== asset.issuer) continue;
        const sp = addr(t[2]);
        if (sp) spenders.add(sp);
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
    if (ae.xdr === null || ae.liveUntilLedgerSeq === null || ae.liveUntilLedgerSeq < pinLedger) continue; // entry gone / expired at pin
    const v = decodeAllowance(ae.xdr);
    if (v.amount > 0n && v.liveUntil >= pinLedger) liveSpenders.push({ spender: sp, amount: v.amount.toString(), liveUntil: v.liveUntil });
  }
  facts.allowances = {
    maxEntryTTL,
    lockUpperBound: ie?.lastModifiedLedgerSeq ?? null,
    eventWindow: scan && scan.complete ? { from: scan.startLedger, to: scan.endLedger } : null,
    liveSpenders,
    unreadSpenders,
  };
  return done();
}
