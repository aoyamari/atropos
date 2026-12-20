/* eslint-disable @typescript-eslint/no-explicit-any -- decoded XDR unions are walked structurally */
import { Address, Asset, Contract, Keypair, StrKey, xdr } from '@stellar/stellar-sdk/base';
import type { AccountFacts, AdminRef, ContractFacts, Facts, SignerFact } from './types.js';

/** One raw ledger entry exactly as returned by Soroban RPC getLedgerEntries (or absent). */
export interface EntryEvidence {
  role: 'issuer_account' | 'sac_instance' | 'admin_account' | 'admin_contract_instance' | 'target_contract_instance' | 'issuer_offer';
  key: string; // base64 LedgerKey XDR
  xdr: string | null; // base64 LedgerEntryData XDR, null = not found on any queried RPC
  lastModifiedLedgerSeq: number | null;
  liveUntilLedgerSeq: number | null;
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
  complete: boolean; // full pagination reached without error
  listedIds: string[]; // all offer ids of the issuer (any asset)
}

export interface Evidence {
  entries: EntryEvidence[];
  sacDeploySimulation: SimDeployEvidence[];
  offers: OffersEvidence;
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
export function factsFromEvidence(network: { name: string; passphrase: string }, pinLedger: number, target: Target, ev: Evidence): FactsResult {
  const errs: string[] = [];
  const byRole = (role: EntryEvidence['role']) => ev.entries.filter((e) => e.role === role);
  for (const e of ev.entries) {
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

  const offersComplete = ev.offers.complete;
  const facts: Facts = {
    network: network.name,
    pinLedger,
    target: target.kind === 'asset' ? { ...target } : asset ? { kind: 'contract', contractId, asset } : { kind: 'contract', contractId },
    offers: { complete: false, issuerSellingOfferIds: [] },
  };
  if (targetContract) facts.targetContract = targetContract;
  if (!asset) {
    facts.offers = { complete: true, issuerSellingOfferIds: [] };
    return { facts, integrityErrors: errs };
  }

  // Issuer
  const ie = byRole('issuer_account')[0];
  if (!ie) errs.push('missing issuer_account evidence');
  else if (ie.key !== accountKey(asset.issuer)) errs.push('issuer_account key is not the target issuer');
  else facts.issuer = decodeAccount(asset.issuer, ie);

  // SAC instance
  const se = byRole('sac_instance')[0] ?? (target.kind === 'contract' ? byRole('target_contract_instance')[0] : undefined);
  if (!se) errs.push('missing sac_instance evidence');
  else if (se.key !== instanceKey(contractId)) errs.push('sac_instance key is not the SAC of the target asset');
  else if (se.xdr !== null) {
    const info = decodeInstance(se.xdr);
    if (!info.isStellarAsset) errs.push('SAC instance is not a stellar_asset executable');
    const archived = se.liveUntilLedgerSeq === null || se.liveUntilLedgerSeq < se.observedAtLedger;
    facts.sac = { state: archived ? 'archived' : 'live', admin: info.admin };
  } else {
    const sims = ev.sacDeploySimulation.filter((s) => s.op === 'createStellarAssetContract');
    // "never deployed" is proven only if EVERY recorded simulation succeeded (deploy would not collide
    // with a live or hot-archived instance). Any failure or no simulation => unproven.
    const proven = sims.length > 0 && sims.every((s) => s.ok && s.latestLedger >= se.observedAtLedger);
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

  // Offers: ids of issuer offers that SELL this asset (each backed by its ledger entry XDR).
  const selling: string[] = [];
  let missingOfferEntries = 0;
  const offerEntries = byRole('issuer_offer');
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
  // If the issuer has no sub-entries besides signers, it provably has no offers at all.
  const provablyNoOffers = !!facts.issuer && (!facts.issuer.exists || facts.issuer.numSubEntries === facts.issuer.signers.length);
  facts.offers = { complete: provablyNoOffers || (offersComplete && missingOfferEntries === 0), issuerSellingOfferIds: selling };

  return { facts, integrityErrors: errs };
}
