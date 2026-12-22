import { afterEach, describe, expect, it, vi } from 'vitest';
import { Account, Address, Keypair, rpc, SorobanDataBuilder, StrKey, xdr, type Transaction } from '@stellar/stellar-sdk';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { verifyBundleOffline } from '@atropos/core';
import { collectBundle } from '@atropos/fetch';
import { Chain, labNetwork, type TxResult } from '../src/chain.js';
import { runCeremony } from '../src/ceremony.js';

vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(), mkdirSync: vi.fn(), writeFileSync: vi.fn(), renameSync: vi.fn(), existsSync: vi.fn(),
}));
vi.mock('@atropos/core', () => ({
  accountKey: vi.fn(), decodeAccount: () => ({ numSubEntries: 0, signers: [] }), verifyBundleOffline: vi.fn(() => ({ ok: true })),
}));
vi.mock('@atropos/fetch', () => ({
  networkByName: vi.fn(), collectBundle: vi.fn(), rpcCall: async () => ({ entries: [{ xdr: 'account' }] }),
}));

const hash = 'ab'.repeat(32);
const simError = 'HostError: Error(Auth, InvalidAction)';
const auth = xdr.ScError.sceAuth(xdr.ScErrorCode.scecInvalidAction);
function diagnostic(error: xdr.ScError) {
  const event = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(), contractId: null, type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: [xdr.ScVal.scvError(error)], data: xdr.ScVal.scvVoid() })),
    }),
  });
  return xdr.DiagnosticEvent.fromXdr(event.toXdr('base64'), 'base64');
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Soroban final receipts', () => {
  const receipt = { status: 'FAILED', txHash: hash, ledger: 42, envelopeXdr: { toXdr: () => 'envelope' }, diagnosticEventsXdr: [diagnostic(auth)] };
  async function settle(overrides = {}, status = 'PENDING') {
    vi.useFakeTimers();
    const chain = new Chain(labNetwork('testnet'));
    vi.spyOn(chain.r, 'sendTransaction').mockResolvedValue({ status, hash } as rpc.Api.SendTransactionResponse);
    vi.spyOn(chain.r, 'getTransaction').mockResolvedValue({ ...receipt, ...overrides } as unknown as rpc.Api.GetTransactionResponse);
    const tx = { hash: () => new Uint8Array(32).fill(0xab), toXdr: () => 'envelope' } as unknown as Transaction;
    const pending = chain.submitSoroban(tx, simError);
    await vi.runAllTimersAsync();
    return pending;
  }

  it('records typed Auth/InvalidAction only from the matching failed RPC receipt', async () => {
    expect(await settle()).toMatchObject({ ok: false, hash, ledger: 42, rpcStatus: 'FAILED', authDiagnostic: { type: 'sceAuth', code: 'scecInvalidAction' } });
  });

  it.each([
    { txHash: 'cd'.repeat(32) }, { envelopeXdr: { toXdr: () => 'different' } }, { ledger: 0 }, { ledger: undefined },
  ])('does not confirm a mismatched or incomplete receipt %#', async (overrides) => {
    expect(await settle(overrides)).toMatchObject({ ok: false, stage: 'inconclusive' });
  });

  it.each([undefined, xdr.ScError.sceStorage(xdr.ScErrorCode.scecInvalidAction), xdr.ScError.sceAuth(xdr.ScErrorCode.scecInternalError)])('does not promote a simulation message over missing or unrelated diagnostics %#', async (error) => {
    expect((await settle({ diagnosticEventsXdr: error && [diagnostic(error)] })).authDiagnostic).toBeUndefined();
  });

  it('does not call a send error a submission after failed simulation', async () => {
    expect(await settle({}, 'ERROR')).toMatchObject({ ok: false, stage: 'rejected-at-submit' });
  });
  it.each(['NOT_FOUND', 'UNKNOWN'])('keeps %s attempts inconclusive', async (status) => {
    expect(await settle({ status })).toMatchObject({ ok: false, stage: 'inconclusive' });
  });
});

const confirmed: TxResult = {
  ok: false, hash, ledger: 42, stage: 'simulation-failed-then-submitted', rpcStatus: 'FAILED', detail: simError, issuerSigned: true,
  authDiagnostic: { type: 'sceAuth', code: 'scecInvalidAction' },
};

it.each(['missing', 'wrong signer', 'wrong invocation', 'wrong key', 'matched'])('binds the signed probe before submission: %s', async (kind) => {
  const chain = new Chain(labNetwork('testnet'));
  const issuer = Keypair.random(), payer = Keypair.random();
  const sac = StrKey.encodeContract(new Uint8Array(32));
  const mint = (amount: bigint) => chain.mintOp(sac, payer.publicKey(), amount);
  const body = mint(kind === 'wrong invocation' ? 2n : 1n).body;
  if (body.type !== 'invokeHostFunction' || body.invokeHostFunctionOp.hostFunction.type !== 'hostFunctionTypeInvokeContract') throw new Error('expected contract call');
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(new xdr.SorobanAddressCredentials({
      address: new Address((kind === 'wrong signer' ? payer : issuer).publicKey()).toScAddress(),
      nonce: 3n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(body.invokeHostFunctionOp.hostFunction.invokeContract), subInvocations: [],
    }),
  });
  vi.spyOn(chain.r, 'getAccount').mockImplementation(async () => new Account(payer.publicKey(), '1'));
  vi.spyOn(chain.r, 'getLatestLedger').mockResolvedValue({ sequence: 40 } as rpc.Api.GetLatestLedgerResponse);
  vi.spyOn(chain.r, 'simulateTransaction').mockResolvedValueOnce({
    _parsed: true, transactionData: new SorobanDataBuilder(), result: { auth: kind === 'missing' ? [] : [entry] },
  } as rpc.Api.SimulateTransactionResponse).mockResolvedValue({ error: simError } as rpc.Api.SimulateTransactionResponse);
  const submit = vi.spyOn(chain, 'submitSoroban').mockResolvedValue({ ok: false, hash, stage: 'submitted' });
  const result = await chain.soroban(payer, mint(1n), new Map([[issuer.publicKey(), kind === 'wrong key' ? payer : issuer]]), { forceSubmit: true, requireIssuer: issuer.publicKey() });
  if (kind === 'matched') {
    expect(submit).toHaveBeenCalledOnce();
    expect(result.issuerSigned).toBe(true);
  } else {
    expect(result.stage).toBe('inconclusive');
    expect(submit).not.toHaveBeenCalled();
  }
});
const bundle = (status: string) => ({ result: { status, reasons: [], paths: [] }, pin: { ledger: 43 }, digest: { value: hash }, evidence: {} }) as unknown as Awaited<ReturnType<typeof collectBundle>>;

// Offline orchestration harness: public identifiers only, no signing, network or filesystem writes.
function ceremony() {
  const keys = [1, 2, 3, 4].map((n) => Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(n))));
  let i = 0;
  vi.spyOn(Keypair, 'random').mockImplementation(() => keys[i++]!);
  vi.spyOn(xdr.LedgerEntryData, 'fromXDR').mockReturnValue({ account: { flags: 0 } } as xdr.LedgerEntryData);
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ _embedded: { records: [] } })));
  vi.mocked(collectBundle).mockResolvedValue(bundle('CAPPED'));
  const p = Chain.prototype;
  const success: TxResult = { ok: true, hash, ledger: 40, stage: 'submitted' };
  const fund = vi.spyOn(p, 'friendbot').mockResolvedValue(1);
  const classic = vi.spyOn(p, 'classic').mockResolvedValue(success);
  vi.spyOn(p, 'sacAdmin').mockResolvedValueOnce({ admin: null, liveUntil: null }).mockResolvedValue({ admin: keys[1]!.publicKey(), liveUntil: 100 });
  vi.spyOn(p, 'waitHorizonLedger').mockResolvedValue(43);
  vi.spyOn(rpc.Server.prototype, 'getLatestLedger').mockResolvedValue({ sequence: 41 } as rpc.Api.GetLatestLedgerResponse);
  const deploy = vi.spyOn(p, 'deploySac').mockResolvedValue({ ...success, ledger: 41, rpcStatus: 'SUCCESS' });
  const balance = vi.spyOn(p, 'balance').mockResolvedValue(20_000_000n);
  const attempts = vi.spyOn(p, 'soroban').mockResolvedValue(confirmed);
  const print = vi.fn();
  const run = (deploySacAfterLock = true) => runCeremony({ network: 'testnet', outDir: 'out', code: 'TEST', supply: 2n, color: false, deploySacAfterLock, print, log: vi.fn() });
  return { run, fund, classic, deploy, balance, attempts, print };
}

describe('ceremony authorization gate', () => {
  it('requires two receipts and preserves the proof for both', async () => {
    const result = await ceremony().run();
    expect(result.passed).toBe(true);
    for (const key of ['mint_signed_by_issuer_key', 'approve_from_issuer_signed_by_issuer_key']) {
      expect(result.tx[key]).toMatchObject({ ...confirmed, verdict: 'on-chain-failed' });
    }
  });

  it.each([
    [{ stage: 'simulation-failed', hash: '', ledger: undefined }, 'simulation-failed'],
    [{ stage: 'rejected-at-submit', ledger: undefined }, 'submission-rejected'],
    [{ stage: 'inconclusive' }, 'inconclusive'], [{ rpcStatus: undefined }, 'inconclusive'],
    [{ authDiagnostic: undefined }, 'inconclusive'], [{ hash: 'bad' }, 'inconclusive'], [{ issuerSigned: undefined }, 'inconclusive'],
    [{ ledger: 0 }, 'inconclusive'], [{ ledger: undefined }, 'inconclusive'],
  ] as const)('never passes unconfirmed checks %#', async (override, verdict) => {
    const { run, attempts, print } = ceremony();
    attempts.mockResolvedValueOnce({ ...confirmed, ...override });
    const result = await run();
    expect(result.passed).toBe(false);
    expect(result.afterLock?.mint).toBe(verdict);
    expect(print).toHaveBeenCalledWith(expect.stringMatching(/SAC.mint.*INCONCLUSIVE/));
    expect(print).not.toHaveBeenCalledWith(expect.stringContaining('CEREMONY PASS'));
  });

  it('fails if approve succeeds', async () => {
    const { run, attempts } = ceremony();
    attempts.mockResolvedValueOnce(confirmed).mockResolvedValueOnce({ ok: true, hash, ledger: 43, stage: 'submitted', rpcStatus: 'SUCCESS' });
    expect(await run()).toMatchObject({ passed: false, afterLock: { approve: 'accepted' } });
  });

  it('records a failed RPC probe as inconclusive without publishing exception text', async () => {
    const { run, attempts } = ceremony();
    attempts.mockResolvedValueOnce(confirmed).mockRejectedValueOnce(new Error('private transport detail'));
    const result = await run();
    expect(result).toMatchObject({ passed: false, afterLock: { approve: 'inconclusive' } });
    expect(JSON.stringify(result)).not.toContain('private transport detail');
  });
});

describe('mandatory ceremony checks', () => {
  it('validates output before funding or issuing', async () => {
    const { run, fund, classic } = ceremony();
    vi.mocked(writeFileSync).mockImplementationOnce(() => { throw new Error('unwritable'); });
    await expect(run()).rejects.toThrow(/unwritable/);
    expect(fund).not.toHaveBeenCalled();
    expect(classic).not.toHaveBeenCalled();
  });

  it('refuses an existing output target before funding', async () => {
    const { run, fund } = ceremony();
    vi.mocked(existsSync).mockReturnValueOnce(true);
    await expect(run()).rejects.toThrow(/already exists/);
    expect(fund).not.toHaveBeenCalled();
  });

  it('persists public identifiers before lock and the receipt immediately after, even if collection fails', async () => {
    const { run, classic } = ceremony();
    classic.mockResolvedValue({ ok: true, hash, ledger: 40, stage: 'submitted', detail: 'not public' });
    vi.mocked(collectBundle).mockRejectedValueOnce(new Error('interrupted'));
    await expect(run(false)).rejects.toThrow(/interrupted/);
    const [before, after] = vi.mocked(renameSync).mock.invocationCallOrder;
    const lock = classic.mock.invocationCallOrder[2]!;
    expect(before).toBeLessThan(lock);
    expect(after).toBeGreaterThan(lock);
    expect(renameSync).toHaveBeenLastCalledWith(expect.any(String), 'out/ceremony-checkpoint.json');
    const snapshots = vi.mocked(writeFileSync).mock.calls.map(([, data]) => JSON.parse(String(data)));
    expect(snapshots[1]).toMatchObject({ phase: 'before-lock', tx: { trust_and_issue: { hash } } });
    expect(snapshots[1].tx.lock_issuer).toBeUndefined();
    expect(snapshots[2]).toMatchObject({ phase: 'locked', supplyStroops: '20000000', tx: { lock_issuer: { hash, ledger: 40 } } });
    expect(Object.values(snapshots[2].accounts)).toEqual(Array(3).fill(expect.stringMatching(/^G[A-Z2-7]{55}$/)));
    expect(JSON.stringify(snapshots)).not.toContain('not public');
  });

  it('will not proceed from an unconfirmed setup transaction', async () => {
    const { run, classic } = ceremony();
    classic.mockResolvedValue({ ok: true, hash, stage: 'submitted' });
    await expect(run()).rejects.toThrow(/INCONCLUSIVE/);
    expect(classic).toHaveBeenCalledTimes(1);
  });

  it.each([null, 19_999_999n])('stops before lock on a missing or incorrect issued balance (%s)', async (amount) => {
    const { run, balance, classic } = ceremony();
    balance.mockResolvedValue(amount);
    await expect(run(false)).rejects.toThrow(/treasury/);
    expect(classic).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('checks requested stroops again after locking (deploy=%s)', async (optional) => {
    const { run, balance, deploy } = ceremony();
    balance.mockResolvedValueOnce(20_000_000n).mockResolvedValue(1n);
    expect(await run(optional)).toMatchObject({ passed: false, treasuryStroops: '1' });
    expect(deploy).not.toHaveBeenCalled();
  });

  it('does not accept an unchanged but wrong balance across the optional attempts', async () => {
    const { run, balance } = ceremony();
    balance.mockResolvedValueOnce(20_000_000n).mockResolvedValueOnce(20_000_000n).mockResolvedValue(1n);
    expect((await run()).passed).toBe(false);
  });

  it.each(['status', 'verification'])('skips all optional transactions on mandatory bundle %s failure', async (what) => {
    const { run, classic, deploy } = ceremony();
    if (what === 'status') vi.mocked(collectBundle).mockResolvedValueOnce(bundle('UNKNOWN'));
    else vi.mocked(verifyBundleOffline).mockReturnValueOnce({ ok: false } as ReturnType<typeof verifyBundleOffline>);
    expect((await run()).passed).toBe(false);
    expect(classic).toHaveBeenCalledTimes(3);
    expect(deploy).not.toHaveBeenCalled();
  });
});
