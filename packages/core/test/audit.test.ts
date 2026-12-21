/**
 * Regression tests for the pre-release audit of e1f91bd (P0.1–P0.4).
 * All offline: real recorded bundles, mutated, re-sealed (so the digest is valid) and re-verified.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Account, Address, Asset, Networks, Operation, TransactionBuilder, xdr } from '@stellar/stellar-sdk/base';
import { describe, expect, it } from 'vitest';
import { checkCeremonyTxs, classify, computeDigest, findDuplicateJsonKeys, validateBundle, verifyBundleOffline, verifyBundleText, type Bundle, type TxEvidence } from '../src/index.js';
import { cappedFacts, closedAllowances } from './helpers.js';

const repo = join(import.meta.dirname, '..', '..', '..');
const load = (p: string) => JSON.parse(readFileSync(join(repo, p), 'utf8')) as Bundle;
const reseal = (b: Bundle) => {
  b.digest.value = computeDigest(b);
  return verifyBundleOffline(b);
};
const errorsOf = (b: Bundle) => {
  const v = reseal(b);
  return [...v.schemaErrors, ...v.integrityErrors].join(' | ');
};
const scv = (g: string) => Address.fromString(g).toScVal().toXDR('base64');
const OTHER_G = 'GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY';

describe('P0.1 target identity, strict schema, duplicate JSON keys, JCS failures', () => {
  it('target.input naming another asset (input AQUA, evidence ZOMB) is refused', () => {
    const b = load('fixtures/mainnet/zomb-capped.json');
    expect(reseal(b).ok).toBe(true);
    b.target.input = 'AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA';
    const v = reseal(b);
    expect(v.ok).toBe(false);
    expect(v.schemaErrors.join()).toMatch(/does not name the target/);
  });
  it('non-canonical input (whitespace, lower-cased issuer) is refused', () => {
    for (const input of [' ZOMB:GBGMZVSIHG7QPMD2I7DYLNTYN3KSFEP47E32C7YCDGCWV4X5NLYVM3M7', 'ZOMB:gbgmzvsihg7qpmd2i7dylntyn3ksfep47e32c7ycdgcwv4x5nlyvm3m7']) {
      const b = load('fixtures/mainnet/zomb-capped.json');
      b.target.input = input;
      expect(reseal(b).ok).toBe(false);
    }
  });
  it('contract target: input must be the contract id', () => {
    const b = load('fixtures/mainnet/blnd-admin-contract.json');
    expect(reseal(b).ok).toBe(true);
    b.target.input = 'BLND:GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY';
    expect(reseal(b).schemaErrors.join()).toMatch(/does not name the target/);
  });
  it('unknown or missing nested properties are refused', () => {
    const b1 = load('fixtures/mainnet/zomb-capped.json');
    (b1 as unknown as Record<string, unknown>).extra = 1;
    expect(reseal(b1).schemaErrors.join()).toMatch(/top-level/);
    const b2 = load('fixtures/mainnet/zomb-capped.json');
    (b2.evidence.entries[0] as unknown as Record<string, unknown>).note = 'x';
    expect(reseal(b2).schemaErrors.join()).toMatch(/entries\[0\] malformed/);
    const b3 = load('fixtures/mainnet/zomb-capped.json');
    b3.pin.rpcs = [];
    expect(reseal(b3).schemaErrors.join()).toMatch(/pin must be/);
    const b4 = load('fixtures/mainnet/zomb-capped.json');
    b4.evidence.entries[0]!.sources = [];
    expect(reseal(b4).schemaErrors.join()).toMatch(/entries\[0\] malformed/);
  });
  it('duplicate JSON property names are refused before JSON.parse', () => {
    const text = readFileSync(join(repo, 'fixtures/mainnet/zomb-capped.json'), 'utf8');
    expect(verifyBundleText(text).ok).toBe(true);
    // JSON.parse would keep the last "status"; the verifier must refuse the text instead.
    const dup = text.replace('"status": "CAPPED"', '"status": "MINTABLE", "status": "CAPPED"');
    expect(dup).not.toBe(text);
    const v = verifyBundleText(dup);
    expect(v.ok).toBe(false);
    expect(v.schemaErrors.join()).toMatch(/duplicate JSON property name \$\.result\.status/);
    const nested = text.replace('"name": "atropos"', '"name": "atropos", "name": "atropos"');
    expect(verifyBundleText(nested).schemaErrors.join()).toMatch(/\$\.generator\.name/);
  });
  it('duplicate-key scanner: no false positives on equal keys in sibling objects or quotes inside strings', () => {
    expect(findDuplicateJsonKeys('{"a":{"x":1},"b":{"x":2},"c":[{"x":1},{"x":2}],"d":"\\"x\\":1, \\"x\\""}')).toEqual([]);
    expect(findDuplicateJsonKeys('{"a":[{"x":1,"x":2}]}')).toEqual(['$.a[0].x']);
  });
  it('JCS / JSON failures give an invalid result, never an exception', () => {
    expect(() => verifyBundleText('{')).not.toThrow();
    expect(verifyBundleText('{').ok).toBe(false);
    expect(verifyBundleText('null').ok).toBe(false);
    const b = load('fixtures/mainnet/zomb-capped.json');
    b.result.paths[0]!.detail = 'lone \ud800 surrogate';
    const v = verifyBundleOffline(b);
    expect(v.ok).toBe(false);
    expect(v.schemaErrors.join()).toMatch(/canonicalizable/);
  });
});

describe('P0.2 P9 evidence binding and conflict rejection', () => {
  const c21 = () => load('bench/testnet/bundles/C21.json');
  it('C21 baseline: the live allowance from the locked issuer => MINTABLE ISSUER_SAC_ALLOWANCES', () => {
    const v = reseal(c21());
    expect(v.ok).toBe(true);
    expect(v.recomputed!.status).toBe('MINTABLE');
    expect(v.recomputed!.reasons.map((r) => r.code)).toContain('ISSUER_SAC_ALLOWANCES');
  });
  it('allowance entry without TTL is an integrity error (was: silently "not live")', () => {
    const b = c21();
    b.evidence.entries.find((e) => e.role === 'issuer_allowance')!.liveUntilLedgerSeq = null;
    expect(errorsOf(b)).toMatch(/has no TTL/);
    expect(reseal(b).recomputed!.status).toBe('UNKNOWN');
  });
  it('allowance read before its approve event is an integrity error', () => {
    const b = c21();
    const ev = b.evidence.allowanceScan!.events[0]!;
    b.evidence.entries.find((e) => e.role === 'issuer_allowance')!.observedAtLedger = ev.ledger - 1;
    expect(errorsOf(b)).toMatch(/before its approve/);
  });
  it('approve event with from != issuer is rejected, not skipped', () => {
    const b = c21();
    b.evidence.allowanceScan!.events[0]!.topic[1] = scv(OTHER_G);
    expect(errorsOf(b)).toMatch(/from != issuer/);
    expect(reseal(b).recomputed!.status).toBe('UNKNOWN');
  });
  it('approve event outside the scanned window is rejected', () => {
    const b = c21();
    b.evidence.allowanceScan!.events[0]!.ledger = b.evidence.allowanceScan!.startLedger - 1;
    expect(errorsOf(b)).toMatch(/outside the scanned window/);
  });
  it('a source RPC not listed in pin.rpcs is rejected', () => {
    const b = c21();
    b.evidence.entries[0]!.sources = ['https://evil.example'];
    expect(errorsOf(b)).toMatch(/not listed in pin\.rpcs/);
  });
  it('"never deployed" cannot close P9 next to allowance evidence (conflict => P0)', () => {
    const b = load('fixtures/testnet/locked-no-sac.json');
    expect(reseal(b).recomputed!.status).toBe('CAPPED');
    b.evidence.allowanceScan = { ...c21().evidence.allowanceScan!, events: [] };
    expect(errorsOf(b)).toMatch(/allowance evidence for a SAC proven never deployed/);
    expect(reseal(b).recomputed!.status).toBe('UNKNOWN');
  });
  it('P9 order: a live allowance wins over absent_proven', () => {
    const f = cappedFacts({ sac: { state: 'absent_proven' }, allowances: closedAllowances({ liveSpenders: [{ spender: 'GX', amount: '1', liveUntil: 500 }] }) });
    expect(classify(f).status).toBe('MINTABLE');
  });
});

describe('P0.2 deploy simulations are bound to operation, network and asset', () => {
  const base = () => load('fixtures/testnet/locked-no-sac.json');
  it('baseline: bound simulation proves never-deployed => CAPPED', () => {
    const b = base();
    expect(b.evidence.sacDeploySimulation[0]).toMatchObject({ network: Networks.TESTNET, asset: `${(b.target as { code: string }).code}:${(b.target as { issuer: string }).issuer}` });
    expect(reseal(b).recomputed!.status).toBe('CAPPED');
  });
  it.each([[true, 'HostError: Error(Storage, ExistingValue)'], [true, ''], [false, null], [false, ''], [false, '   ']] as const)(
    'rejects inconsistent simulation ok=%s error=%j even after resealing', (ok, error) => {
      const b = base();
      Object.assign(b.evidence.sacDeploySimulation[0]!, { ok, error });
      const v = reseal(b);
      expect(v.schemaErrors.join()).toMatch(/sacDeploySimulation/);
      expect(v.ok).toBe(false);
    },
  );
  it('simulation labelled with another asset is refused', () => {
    const b = base();
    b.evidence.sacDeploySimulation[0]!.asset = 'ZOMB:GBGMZVSIHG7QPMD2I7DYLNTYN3KSFEP47E32C7YCDGCWV4X5NLYVM3M7';
    expect(errorsOf(b)).toMatch(/deploy simulation is for/);
  });
  it('simulation envelope deploying another asset is refused', () => {
    const b = base();
    const tx = new TransactionBuilder(new Account(OTHER_G, '0'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.createStellarAssetContract({ asset: new Asset('OTHER', OTHER_G) }))
      .setTimeout(0)
      .build();
    b.evidence.sacDeploySimulation[0]!.envelopeXdr = tx.toEnvelope().toXDR('base64');
    expect(errorsOf(b)).toMatch(/not a single createStellarAssetContract of the target asset/);
    expect(reseal(b).recomputed!.status).toBe('UNKNOWN');
  });
  it('simulation built for another network is refused', () => {
    const b = base();
    b.evidence.sacDeploySimulation[0]!.network = Networks.PUBLIC;
    expect(errorsOf(b)).toMatch(/another network/);
  });
  it('conflicting simulations (one ok, one refused by the host) => P0, never CAPPED', () => {
    const b = base();
    const s0 = b.evidence.sacDeploySimulation[0]!;
    b.evidence.sacDeploySimulation.push({ ...s0, ok: false, error: 'HostError: Error(Storage, ExistingValue)' });
    expect(errorsOf(b)).toMatch(/simulations disagree/);
    expect(reseal(b).recomputed!.status).toBe('UNKNOWN');
  });
  it('mainnet: one RPC simulation is not enough for "never deployed"', () => {
    const b = load('docs/scan-bundles/mainnet/xld.json');
    const sims = b.evidence.sacDeploySimulation;
    expect(new Set(sims.filter((x) => x.ok).map((x) => x.rpc)).size).toBeGreaterThanOrEqual(2);
    b.evidence.sacDeploySimulation = [sims[0]!];
    expect(reseal(b).recomputed!.paths.find((p) => p.id === 'P5')!.state).toBe('unknown');
  });
});

describe('P0.3 ceremony transactions: result and meta bound to their own envelope', () => {
  const lockOf = (run: string) => load(`docs/ceremony/${run}/ceremony-bundle-after-deploy.json`).evidence.ceremonyTxs!.find((t) => t.role === 'issuer_lock')!;
  const deployOf = (run: string) => load(`docs/ceremony/${run}/ceremony-bundle-after-deploy.json`).evidence.ceremonyTxs!.find((t) => t.role === 'sac_deploy')!;
  const b1 = () => load('docs/ceremony/run-1/ceremony-bundle-after-deploy.json');
  const ctx = (b: Bundle) => ({ issuer: (b.target as { issuer: string }).issuer, sac: b.target.contractId, asset: { code: (b.target as { code: string }).code, issuer: (b.target as { issuer: string }).issuer } });
  const check = (txs: TxEvidence[]) => {
    const b = b1();
    const c = ctx(b);
    return checkCeremonyTxs(Networks.TESTNET, b.pin.ledger + 10, c.issuer, c.sac, txs, c.asset);
  };
  it('baseline: run-1 lock + deploy are consistent', () => {
    expect(check([lockOf('run-1'), deployOf('run-1')]).errors).toEqual([]);
  });
  it('rejects a swap of only the deploy resultXdr between successful runs', () => {
    const b = b1();
    const deploy = b.evidence.ceremonyTxs!.find((t) => t.role === 'sac_deploy')!;
    const other = deployOf('run-2').resultXdr;
    expect(other).not.toBe(deploy.resultXdr);
    deploy.resultXdr = other;
    const v = reseal(b);
    expect(v.digestOk).toBe(true);
    expect(v.integrityErrors.join()).toMatch(/deploy result/);
    expect(v.recomputed?.status).toBe('UNKNOWN');
    expect(v.ok).toBe(false);
  });
  it('rejects a failed second lock operation even under txSuccess', () => {
    const b = load('docs/scan-bundles/testnet/golden-demo-b-lock-deploy-tx.json');
    const lock = b.evidence.ceremonyTxs!.find((t) => t.role === 'issuer_lock')!;
    const res = xdr.TransactionResult.fromXDR(lock.resultXdr, 'base64');
    if (res.result.type !== 'txSuccess') throw new Error('expected successful lock');
    expect(res.result.results).toHaveLength(2);
    res.result.results[1] = xdr.OperationResult.opInner(xdr.OperationResultTr.setOptions(xdr.SetOptionsResult.setOptionsLowReserve()));
    lock.resultXdr = res.toXDR('base64');
    expect(errorsOf(b)).toMatch(/operation did not succeed/);
  });
  it('checks the deploy operation events, not only its returned address', () => {
    const deploy = deployOf('run-1');
    const m = xdr.TransactionMeta.fromXDR(deploy.resultMetaXdr, 'base64');
    if (m.type !== 'v4') throw new Error('expected v4 meta');
    m.v4.operations[0]!.events.push(new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(), contractId: null, type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [], data: xdr.ScVal.scvVoid() })),
    }));
    deploy.resultMetaXdr = m.toXDR('base64');
    expect(check([deploy]).errors.join()).toMatch(/deploy result/);
  });
  it('run-1 envelope + run-2 meta is refused (sequence bump of another tx)', () => {
    const swapped = { ...lockOf('run-1'), resultMetaXdr: lockOf('run-2').resultMetaXdr };
    expect(check([swapped, deployOf('run-1')]).errors.join()).toMatch(/sequence number|another tx|does not change|no setOptions/);
    const swapped2 = { ...deployOf('run-1'), resultMetaXdr: deployOf('run-2').resultMetaXdr };
    expect(check([lockOf('run-1'), swapped2]).errors.join()).toMatch(/sequence number|another tx|no createStellarAssetContract/);
  });
  it('run-1 lock envelope carrying run-2 result/meta and run-2 ledger is refused', () => {
    const l2 = lockOf('run-2');
    const swapped = { ...lockOf('run-1'), resultXdr: l2.resultXdr, resultMetaXdr: l2.resultMetaXdr, ledger: l2.ledger };
    expect(check([swapped]).errors.length).toBeGreaterThan(0);
  });
  it('run-2 transactions are refused for the run-1 asset', () => {
    expect(check([lockOf('run-2'), deployOf('run-2')]).errors.join()).toMatch(/no setOptions by the issuer|no createStellarAssetContract of the target asset/);
  });
  it('lock and deploy must be two different transactions', () => {
    const l = lockOf('run-1');
    expect(check([l, { ...l, role: 'sac_deploy' }]).errors.join()).toMatch(/same transaction hash/);
  });
  it('a bundle with swapped ceremony meta verifies as UNKNOWN (P0), never CAPPED', () => {
    const b = b1();
    const i = b.evidence.ceremonyTxs!.findIndex((t) => t.role === 'issuer_lock');
    b.evidence.ceremonyTxs![i] = { ...b.evidence.ceremonyTxs![i]!, resultMetaXdr: lockOf('run-2').resultMetaXdr };
    const v = reseal(b);
    expect(v.recomputed!.status).toBe('UNKNOWN');
    expect(v.ok).toBe(false);
  });
});

describe('P0.4 mainnet quorum', () => {
  it('a mainnet entry backed by a single RPC is an integrity error', () => {
    const b = load('fixtures/mainnet/zomb-capped.json');
    b.evidence.entries[0]!.sources = [b.evidence.entries[0]!.sources[0]!];
    expect(errorsOf(b)).toMatch(/needs 2 that agree/);
    expect(reseal(b).recomputed!.status).toBe('UNKNOWN');
  });
  it('schema of a sealed real bundle stays valid', () => expect(validateBundle(load('fixtures/mainnet/zomb-capped.json'))).toEqual([]));
});
