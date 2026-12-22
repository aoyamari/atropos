/* eslint-disable @typescript-eslint/no-explicit-any -- SDK v17 XDR unions are walked structurally */
import {
  Account,
  Address,
  Asset,
  authorizeEntry,
  Contract,
  Horizon,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  StrKey,
  TransactionBuilder,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { createHash } from 'node:crypto';
import { decodeInstance, instanceKey } from '@atropos/core';
import { rpcCall } from '@atropos/fetch';

export interface LabNetwork {
  name: 'testnet' | 'local';
  passphrase: string;
  rpc: string;
  horizon: string;
  friendbot: string;
}

export function labNetwork(name: 'testnet' | 'local'): LabNetwork {
  if (name === 'testnet') {
    return { name, passphrase: 'Test SDF Network ; September 2015', rpc: 'https://soroban-testnet.stellar.org', horizon: 'https://horizon-testnet.stellar.org', friendbot: 'https://friendbot.stellar.org' };
  }
  // stellar/quickstart --local defaults; override with ATROPOS_LOCAL_URL (e.g. http://127.0.0.1:8000)
  const base = (process.env.ATROPOS_LOCAL_URL ?? 'http://localhost:8000').replace(/\/$/, '');
  return { name, passphrase: 'Standalone Network ; February 2017', rpc: `${base}/rpc`, horizon: base, friendbot: `${base}/friendbot` };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TxResult {
  ok: boolean;
  hash: string;
  ledger?: number;
  stage: 'submitted' | 'rejected-at-submit' | 'simulation-failed-then-submitted' | 'simulation-failed' | 'inconclusive';
  rpcStatus?: 'SUCCESS' | 'FAILED';
  issuerSigned?: true;
  authDiagnostic?: { type: 'sceAuth'; code: 'scecInvalidAction' };
  detail?: string; // result codes / host error
}

/** Signers for Soroban auth entries: G address -> Keypair, or C address -> 'contract' (custom account, empty signature). */
export type AuthSigners = Map<string, Keypair | 'contract'>;

// Ceremony probes are direct SAC calls. Never sign an unexpected invocation or
// mistake rejection of a missing signature for rejection of a locked issuer.
function matchesProbe(entries: xdr.SorobanAuthorizationEntry[], func: xdr.HostFunction, issuer: string, signer: Keypair | 'contract' | undefined): boolean {
  if (entries.length !== 1 || !signer || signer === 'contract' || signer.publicKey() !== issuer) return false;
  const { credentials: c, rootInvocation: root } = entries[0]!;
  const cred = c.type === 'sorobanCredentialsAddressV2' ? c.addressV2 : c.type === 'sorobanCredentialsAddress' ? c.address : null;
  return !!cred && Address.fromScAddress(cred.address).toString() === issuer && root.subInvocations.length === 0 &&
    root.function.type === 'sorobanAuthorizedFunctionTypeContractFn' && func.type === 'hostFunctionTypeInvokeContract' &&
    root.function.contractFn.toXdr('base64') === func.invokeContract.toXdr('base64');
}

export class Chain {
  readonly h: Horizon.Server;
  readonly r: rpc.Server;
  constructor(readonly net: LabNetwork, readonly log: (m: string) => void = () => {}) {
    const allowHttp = net.name === 'local';
    this.h = new Horizon.Server(net.horizon, { allowHttp });
    this.r = new rpc.Server(net.rpc, { allowHttp });
  }

  /** Exactly one Friendbot funding, retried with exponential backoff up to 5 attempts. */
  async friendbot(pub: string): Promise<number> {
    for (let i = 1; i <= 5; i++) {
      try {
        const res = await fetch(`${this.net.friendbot}/?addr=${encodeURIComponent(pub)}`, { signal: AbortSignal.timeout(30000) });
        if (res.ok) return i;
        const body = await res.text();
        if (/already|op_already_exists|createAccountAlreadyExist/i.test(body)) return i;
        this.log(`friendbot HTTP ${res.status} (attempt ${i}/5)`);
      } catch (e) {
        this.log(`friendbot error (attempt ${i}/5): ${(e as Error).message}`);
      }
      if (i < 5) await sleep(1000 * 2 ** (i - 1));
    }
    throw new Error('friendbot failed after 5 attempts');
  }

  async classic(source: Keypair, ops: xdr.Operation[], signers: Keypair[], extra?: (tx: Transaction) => void): Promise<TxResult> {
    const acc = await this.h.loadAccount(source.publicKey());
    let b = new TransactionBuilder(acc, { fee: '10000', networkPassphrase: this.net.passphrase });
    for (const o of ops) b = b.addOperation(o);
    const tx = b.setTimeout(180).build();
    for (const s of signers) tx.sign(s);
    extra?.(tx);
    return this.submitClassic(tx);
  }

  async submitClassic(tx: Transaction): Promise<TxResult> {
    const hash = Buffer.from(tx.hash()).toString('hex');
    for (let i = 0; i < 4; i++) {
      try {
        const r: any = await this.h.submitTransaction(tx);
        return { ok: true, hash, ledger: r.ledger, stage: 'submitted' };
      } catch (e: any) {
        const status = e?.response?.status;
        const codes = e?.response?.data?.extras?.result_codes;
        if (codes) return { ok: false, hash, stage: 'rejected-at-submit', detail: JSON.stringify(codes) };
        if (status === 504 || !status) {
          // timeout: check whether it landed
          await sleep(3000);
          const st = await this.r.getTransaction(hash).catch(() => null);
          if (st && st.status === 'SUCCESS') return { ok: true, hash, ledger: (st as any).ledger, stage: 'submitted' };
          if (st && st.status === 'FAILED') return { ok: false, hash, ledger: (st as any).ledger, stage: 'submitted', detail: 'FAILED' };
          continue;
        }
        return { ok: false, hash, stage: 'rejected-at-submit', detail: `HTTP ${status}` };
      }
    }
    throw new Error(`classic submit of ${hash} did not settle`);
  }

  private async signAuth(entries: xdr.SorobanAuthorizationEntry[], signers: AuthSigners): Promise<xdr.SorobanAuthorizationEntry[]> {
    const latest = (await this.r.getLatestLedger()).sequence;
    return Promise.all(
      entries.map(async (e: any) => {
        const t: string = e.credentials.type;
        if (!t.startsWith('sorobanCredentialsAddress')) return e;
        const v2 = t === 'sorobanCredentialsAddressV2';
        const c = v2 ? e.credentials.addressV2 : e.credentials.address;
        const who = Address.fromScAddress(c.address).toString();
        const s = signers.get(who);
        if (s === 'contract' || (!s && who.startsWith('C'))) {
          const creds = new xdr.SorobanAddressCredentials({ address: c.address, nonce: c.nonce, signatureExpirationLedger: latest + 60, signature: xdr.ScVal.scvVoid() } as any);
          return new xdr.SorobanAuthorizationEntry({ credentials: v2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds), rootInvocation: e.rootInvocation } as any);
        }
        if (!s) return e; // left unsigned: the network will reject it, which is what an attacker without the key gets
        return authorizeEntry(e, s, latest + 60, this.net.passphrase);
      }),
    );
  }

  /**
   * Soroban invoke: simulate (record auth) -> sign auth -> re-simulate (enforcing) -> submit.
   * If the enforcing simulation fails, the tx is STILL submitted with the recording-mode resources
   * (forceSubmit). Only getTransaction can establish whether it actually failed on-chain.
   */
  async soroban(source: Keypair, op: xdr.Operation, signers: AuthSigners = new Map(), opts: { forceSubmit?: boolean; requireIssuer?: string } = {}): Promise<TxResult> {
    const build = async (o: xdr.Operation) => new TransactionBuilder(await this.r.getAccount(source.publicKey()), { fee: '2000000', networkPassphrase: this.net.passphrase }).addOperation(o).setTimeout(180).build();
    const tx = await build(op);
    const sim = await this.simulate(tx);
    if (rpc.Api.isSimulationError(sim)) return { ok: false, hash: '', stage: 'simulation-failed', detail: firstLine(sim.error) };
    const body = tx.operations[0]!;
    const entries = sim.result?.auth ?? [];
    const issuer = opts.requireIssuer;
    if (issuer !== undefined && (body.type !== 'invokeHostFunction' || !matchesProbe(entries, body.func, issuer, signers.get(issuer)))) {
      return { ok: false, hash: '', stage: 'inconclusive', detail: 'missing or mismatched issuer authorization' };
    }
    let signedEntry: string | undefined;
    let finalTx: Transaction;
    let simErr: string | undefined;
    if (body.type === 'invokeHostFunction') {
      const auth = await this.signAuth(entries, signers);
      // authorizeEntry verifies the local keypair signature. Bind its exact bytes to the final envelope.
      if (issuer !== undefined) signedEntry = auth[0]!.toXdr('base64');
      const tx2 = await build(Operation.invokeHostFunction({ func: body.func, auth }));
      const sim2 = await this.simulate(tx2);
      if (rpc.Api.isSimulationError(sim2)) {
        simErr = firstLine(sim2.error);
        if (!opts.forceSubmit) return { ok: false, hash: '', stage: 'simulation-failed', detail: simErr };
        finalTx = rpc.assembleTransaction(tx2, sim).build();
      } else finalTx = rpc.assembleTransaction(tx2, sim2).build();
    } else finalTx = rpc.assembleTransaction(tx, sim).build();
    if (issuer !== undefined) {
      const actual = finalTx.operations[0];
      if (!signedEntry || actual?.type !== 'invokeHostFunction' || actual.auth?.length !== 1 || actual.auth[0]!.toXdr('base64') !== signedEntry) {
        return { ok: false, hash: '', stage: 'inconclusive', detail: 'assembled probe lacks the signed issuer entry' };
      }
    }
    finalTx.sign(source);
    const result = await this.submitSoroban(finalTx, simErr);
    return issuer === undefined ? result : { ...result, issuerSigned: true };
  }

  async submitSoroban(finalTx: Transaction, simErr?: string): Promise<TxResult> {
    const hash = Buffer.from(finalTx.hash()).toString('hex');
    const send = () => this.r.sendTransaction(finalTx).catch(() => null);
    let sent = await send();
    for (let i = 0; i < 4 && sent?.status === 'TRY_AGAIN_LATER'; i++) {
      await sleep(2000 * (i + 1));
      sent = await send();
    }
    if (sent?.status === 'ERROR') return { ok: false, hash, stage: 'rejected-at-submit', detail: `send ERROR ${sent.errorResult?.result.type ?? ''}` };
    if (sent?.status === 'TRY_AGAIN_LATER') return { ok: false, hash, stage: 'inconclusive', detail: sent.status };
    for (let i = 0; i < 40; i++) {
      await sleep(1500);
      const st = await this.r.getTransaction(hash).catch(() => null);
      if (!st || (st.status !== 'SUCCESS' && st.status !== 'FAILED')) continue;
      // SDK v17 echoes the requested txHash, so bind the returned envelope too.
      if (st.txHash !== hash || st.envelopeXdr?.toXdr('base64') !== finalTx.toXdr() || !Number.isSafeInteger(st.ledger) || st.ledger <= 0) {
        return { ok: false, hash, stage: 'inconclusive', detail: 'incomplete or mismatched RPC receipt' };
      }
      if (st.status === 'SUCCESS') return { ok: true, hash, ledger: st.ledger, stage: 'submitted', rpcStatus: st.status };
      const auth = st.diagnosticEventsXdr?.some(({ event, inSuccessfulContractCall }) =>
        !inSuccessfulContractCall && event.type.name === 'diagnostic' && event.body.v0.topics.some((t) =>
          t.type === 'scvError' && t.error.type === 'sceAuth' && t.error.code.name === 'scecInvalidAction'));
      return {
        ok: false, hash, ledger: st.ledger, rpcStatus: st.status, stage: simErr ? 'simulation-failed-then-submitted' : 'submitted',
        detail: simErr ?? 'FAILED on-chain', ...(auth ? { authDiagnostic: { type: 'sceAuth', code: 'scecInvalidAction' } } : {}),
      };
    }
    return { ok: false, hash, stage: 'inconclusive', detail: 'transaction did not settle' };
  }

  /** simulateTransaction, retried on transient RPC load errors ("preflight queue full; retry later"). */
  private async simulate(tx: Transaction): Promise<rpc.Api.SimulateTransactionResponse> {
    for (let i = 0; ; i++) {
      try {
        return await this.r.simulateTransaction(tx);
      } catch (e) {
        if (i >= 4 || !/queue full|retry later|timeout|503|502|429/i.test(String((e as Error)?.message ?? e))) throw e;
        this.log(`simulate: ${(e as Error).message}; retry ${i + 1}/4`);
        await sleep(1500 * 2 ** i);
      }
    }
  }

  async deploySac(source: Keypair, asset: Asset): Promise<TxResult> {
    return this.soroban(source, Operation.createStellarAssetContract({ asset }));
  }

  async uploadWasm(source: Keypair, wasm: Uint8Array): Promise<TxResult> {
    return this.soroban(source, Operation.uploadContractWasm({ wasm }));
  }

  async deployWasm(source: Keypair, wasmHash: Uint8Array, salt: Uint8Array): Promise<{ res: TxResult; contractId: string }> {
    const res = await this.soroban(source, Operation.createCustomContract({ address: new Address(source.publicKey()), wasmHash, salt }));
    const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({ networkId: sha256(new TextEncoder().encode(this.net.passphrase)), contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({ address: new Address(source.publicKey()).toScAddress(), salt } as any)) } as any),
    );
    const contractId = StrKey.encodeContract(sha256(preimage.toXdr()));
    return { res, contractId };
  }

  mintOp(sac: string, to: string, amount: bigint): xdr.Operation {
    return new Contract(sac).call('mint', new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' }));
  }

  setAdminOp(sac: string, admin: string): xdr.Operation {
    return new Contract(sac).call('set_admin', new Address(admin).toScVal());
  }

  private async entry(keyB64: string): Promise<{ xdr: string; liveUntilLedgerSeq?: number } | null> {
    const r = await rpcCall(this.net.rpc, 'getLedgerEntries', { keys: [keyB64] });
    return r.entries?.[0] ?? null;
  }

  /** SAC Admin read straight from the instance storage entry. */
  async sacAdmin(sac: string): Promise<{ admin: string | null; liveUntil: number | null }> {
    const e = await this.entry(instanceKey(sac));
    if (!e) return { admin: null, liveUntil: null };
    const info = decodeInstance(e.xdr);
    return { admin: info.admin.kind === 'missing' ? null : info.admin.id, liveUntil: e.liveUntilLedgerSeq ?? null };
  }

  /** Trustline balance in stroops via RPC (no Horizon ingestion lag). null = no trustline. */
  async balance(holder: string, asset: Asset): Promise<bigint | null> {
    const key = xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(holder).xdrAccountId(), asset: asset.toTrustLineXDRObject() } as any));
    const e = await this.entry(key.toXdr('base64'));
    if (!e) return null;
    const d: any = xdr.LedgerEntryData.fromXdr(e.xdr, 'base64');
    return BigInt(d.trustLine.balance);
  }

  async horizonAccount(id: string): Promise<any | null> {
    const res = await fetch(`${this.net.horizon}/accounts/${id}`, { signal: AbortSignal.timeout(20000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`horizon account ${res.status}`);
    return res.json();
  }

  /** Wait until Horizon has ingested `ledger` (history_latest_ledger >= ledger). Throws on timeout: never silently proceeds. */
  async waitHorizonLedger(ledger: number, timeoutMs = 60000): Promise<number> {
    const t0 = Date.now();
    let last = -1;
    while (Date.now() - t0 < timeoutMs) {
      const res: any = await fetch(`${this.net.horizon}/`, { signal: AbortSignal.timeout(10000) }).then((r) => r.json()).catch(() => null);
      last = Number(res?.history_latest_ledger ?? -1);
      if (last >= ledger) return last;
      await sleep(1000);
    }
    throw new Error(`Horizon did not reach ledger ${ledger} within ${timeoutMs} ms (at ${last})`);
  }

}

/**
 * Was a failed attempt a definitive rejection by the network/host, or could it have failed for an
 * unrelated reason (RPC/network error, bad sequence, fee, timeout, resource limits)? Only definitive
 * rejections count as "no mint" evidence in the benchmark.
 */
export function attemptVerdict(r: Pick<TxResult, 'ok' | 'stage' | 'detail'>): 'accepted' | 'rejected' | 'inconclusive' {
  if (r.ok) return 'accepted';
  const d = r.detail ?? '';
  if (r.stage === 'rejected-at-submit') {
    try {
      const codes = JSON.parse(d) as { transaction?: string; operations?: string[] };
      const tx = codes.transaction ?? '';
      if (tx === 'tx_bad_auth' || tx === 'tx_bad_auth_extra') return 'rejected';
      if (tx === 'tx_failed' && (codes.operations ?? []).some((o) => /^op_(bad_auth|no_trust|not_authorized|line_full|underfunded|no_issuer|cross_self|sell_no_issuer|buy_no_issuer)/.test(o))) return 'rejected';
    } catch {
      /* not JSON: HTTP error etc. */
    }
    return 'inconclusive';
  }
  if (/HostError: Error\((Auth|Contract|Storage|Value|Object|Crypto|Context)/.test(d)) return 'rejected';
  return 'inconclusive';
}

function firstLine(s: string): string {
  return String(s).split('\n')[0]!.slice(0, 240);
}

export function sha256(b: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(b).digest());
}

export { Account, Asset, Keypair, Operation };
