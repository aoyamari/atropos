/* eslint-disable @typescript-eslint/no-explicit-any -- XDR / Horizon JSON */
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountKey, decodeAccount, verifyBundleOffline, type Bundle } from '@atropos/core';
import { collectBundle, networkByName, rpcCall } from '@atropos/fetch';
import { Address, Asset, Contract, Keypair, nativeToScVal, Operation, xdr } from '@stellar/stellar-sdk';
import { Chain, labNetwork, type TxResult } from './chain.js';

/**
 * `atropos ceremony`: issue a fixed supply and make it verifiably CAPPED at once.
 *
 *   1. bank (1× Friendbot) creates issuer + treasury; treasury trusts the asset; issuer pays the whole supply.
 *   2. preflight on RPC: issuer flags all clear (no auth_required/revocable/clawback), no subentries
 *      (so no offers, no extra signers), SAC not deployed.
 *   3. lock tx: master weight 0, thresholds 0/0/0, no signers. The SAC does NOT exist yet.
 *   4. atropos check with the lock tx recorded => CAPPED (P5 never-deployed proven, P9 closed: no SAC, no allowance).
 *   5. --deploy-sac-after-lock: a third party deploys the SAC. Admin = the locked issuer by protocol rule.
 *      SAC.mint and SAC.approve(from = issuer) signed with the issuer's own key are both rejected on-chain.
 *      atropos check with lock + deploy tx => CAPPED again: tx meta shows the issuer locked at ledger L and the
 *      SAC instance created at D > L, so no approve() from the issuer was ever authorizable (P9 closed).
 */
export interface CeremonyOptions {
  network: 'testnet' | 'local';
  outDir: string;
  code: string;
  supply: bigint; // whole units (7 decimals added)
  deploySacAfterLock: boolean;
  print: (s: string) => void;
  log: (s: string) => void;
  color: boolean;
}

export interface CeremonyRun {
  network: string;
  startedAt: string;
  seconds: number;
  asset: string;
  sac: string;
  supplyStroops: string;
  treasuryStroops: string | null; // observed after lock, before any optional deployment
  accounts: Record<string, string>; // public keys only
  tx: Record<string, TxResult & { verdict?: CeremonyVerdict }>;
  preflight: { flags: number; numSubEntries: number; signers: number; sacAbsentBeforeLock: boolean; horizonOffers: number | null };
  bundles: { file: string; status: string; reasons: string[]; ledger: number; digest: string; verifyOffline: boolean; ceremonyTxs: string[] }[];
  afterLock?: { sacAdmin: string | null; adminIsLockedIssuer: boolean; mint: CeremonyVerdict; approve: CeremonyVerdict; supplyBefore: string; supplyAfter: string; withoutCeremonyTxs: { status: string; reasons: string[] } };
  passed: boolean;
  failures: string[];
}

const W = 78;

type CeremonyVerdict = 'accepted' | 'on-chain-failed' | 'simulation-failed' | 'submission-rejected' | 'inconclusive';

function hasReceipt(r: TxResult): r is TxResult & { ledger: number } {
  return /^[a-f0-9]{64}$/i.test(r.hash) && Number.isSafeInteger(r.ledger) && (r.ledger ?? 0) > 0;
}

// Unlike the benchmark, the ceremony promises an actual on-chain authorization failure.
function ceremonyVerdict(r: TxResult): CeremonyVerdict {
  if (r.stage === 'simulation-failed') return 'simulation-failed';
  if (r.stage === 'rejected-at-submit') return 'submission-rejected';
  if (!hasReceipt(r) || (r.stage !== 'submitted' && r.stage !== 'simulation-failed-then-submitted')) return 'inconclusive';
  if (r.ok && r.rpcStatus === 'SUCCESS') return 'accepted';
  if (!r.ok && r.issuerSigned && r.rpcStatus === 'FAILED' && r.authDiagnostic?.type === 'sceAuth' && r.authDiagnostic.code === 'scecInvalidAction') return 'on-chain-failed';
  return 'inconclusive';
}

export async function runCeremony(o: CeremonyOptions): Promise<CeremonyRun> {
  const t0 = Date.now();
  const c = (code: string, s: string) => (o.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const green = (s: string) => c('32;1', s);
  const red = (s: string) => c('31;1', s);
  const yellow = (s: string) => c('33;1', s);
  const dim = (s: string) => c('2', s);
  const st = (s: string) => (s === 'CAPPED' ? green(s) : s === 'MINTABLE' ? red(s) : yellow(s));
  const rule = (title: string) => `\n${c('1', `━━ ${title} ${'━'.repeat(Math.max(0, W - title.length - 4))}`)}`;
  const failures: string[] = [];
  const need = (cond: boolean, what: string) => {
    if (!cond) failures.push(what);
    return cond;
  };

  if (!/^[A-Za-z0-9]{1,12}$/.test(o.code)) throw new Error('--code must be 1-12 alphanumeric characters');
  if (o.supply <= 0n) throw new Error('--supply must be positive');
  const chain = new Chain(labNetwork(o.network), o.log);
  const net = networkByName(o.network);
  const bank = Keypair.random();
  const issuer = Keypair.random();
  const treasury = Keypair.random();
  const asset = new Asset(o.code, issuer.publicKey());
  const sac = asset.contractId(chain.net.passphrase);
  const stroops = o.supply * 10_000_000n;
  const tx: CeremonyRun['tx'] = {};
  const accounts: Record<string, string> = { bank: bank.publicKey(), issuer: issuer.publicKey(), treasury: treasury.publicKey() };
  const rec = (k: string, r: TxResult) => {
    tx[k] = { ...r };
    return r;
  };
  const pass = (r: TxResult, what: string) => {
    if (!r.ok) throw new Error(`${what} failed: ${r.stage} ${r.detail ?? ''} ${r.hash}`);
    if (!hasReceipt(r) || r.stage !== 'submitted') throw new Error(`${what} INCONCLUSIVE: missing confirmation`);
    return r;
  };

  // Reserve a writable destination before funding. Never serialize keys, RPC errors or signatures.
  mkdirSync(o.outDir, { recursive: true });
  const files = ['ceremony-run.json', 'ceremony-transcript.txt', 'ceremony-bundle.json'];
  if (o.deploySacAfterLock) files.push('ceremony-bundle-after-deploy.json');
  for (const file of files) if (existsSync(join(o.outDir, file))) throw new Error(`${file} already exists; choose a fresh output directory`);
  const identity = { network: o.network, startedAt: new Date(t0).toISOString(), asset: `${o.code}:${issuer.publicKey()}`, sac, supplyStroops: stroops.toString(), accounts };
  const checkpoint = (phase: 'initialized' | 'before-lock' | 'locked') => {
    const path = join(o.outDir, 'ceremony-checkpoint.json');
    const target = phase === 'initialized' ? path : `${path}.tmp`;
    const receipts = Object.fromEntries(Object.entries(tx).map(([name, { hash, ledger }]) => [name, { hash, ledger }]));
    writeFileSync(target, JSON.stringify({ ...identity, phase, tx: receipts }, null, 2) + '\n', { flag: 'wx' });
    if (target !== path) renameSync(target, path);
  };
  checkpoint('initialized');

  o.print(c('1', `atropos ceremony — ${o.network}: issue ${o.supply} ${o.code}, lock the issuer BEFORE any SAC exists, then verify.`));

  // ---------------------------------------------------------------- 1. issue
  o.print(rule('1/4  Issue the fixed supply'));
  await chain.friendbot(bank.publicKey());
  pass(rec('create_accounts', await chain.classic(bank, [issuer, treasury].map((k) => Operation.createAccount({ destination: k.publicKey(), startingBalance: '5' })), [bank])), 'create accounts');
  const issue = pass(
    rec('trust_and_issue', await chain.classic(bank, [Operation.changeTrust({ asset, source: treasury.publicKey() }), Operation.payment({ source: issuer.publicKey(), destination: treasury.publicKey(), asset, amount: o.supply.toString() })], [bank, treasury, issuer])),
    'issue',
  );
  o.print(`  issuer    ${issuer.publicKey()}`);
  o.print(`  treasury  ${treasury.publicKey()}`);
  o.print(`  issue tx  ${issue.hash}  ledger ${issue.ledger ?? '-'}`);

  // ---------------------------------------------------------------- 2. preflight
  o.print(rule('2/4  Preflight (RPC ledger state, before the lock)'));
  const ent = await rpcCall(chain.net.rpc, 'getLedgerEntries', { keys: [accountKey(issuer.publicKey())] });
  const raw = ent.entries?.[0]?.xdr as string | undefined;
  if (!raw) throw new Error('issuer account not found on RPC');
  const d: any = xdr.LedgerEntryData.fromXDR(raw, 'base64');
  const flags = Number(d.account.flags);
  const acc = decodeAccount(issuer.publicKey(), { role: 'issuer_account', key: '', xdr: raw, lastModifiedLedgerSeq: null, liveUntilLedgerSeq: null, observedAtLedger: 0, sources: [] });
  const offersRes: any = await fetch(`${chain.net.horizon}/accounts/${issuer.publicKey()}/offers?limit=200`, { signal: AbortSignal.timeout(20000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const horizonOffers = Array.isArray(offersRes?._embedded?.records) ? offersRes._embedded.records.length : null;
  const sacBefore = await chain.sacAdmin(sac);
  const preflight = { flags, numSubEntries: acc.numSubEntries, signers: acc.signers.length, sacAbsentBeforeLock: sacBefore.admin === null && sacBefore.liveUntil === null, horizonOffers };
  const ok = (b: boolean) => (b ? green('ok') : red('FAIL'));
  const issued = await chain.balance(treasury.publicKey(), asset);
  o.print(`  treasury ${issued ?? 'missing'} / ${stroops} stroops  ${ok(need(issued === stroops, 'treasury does not hold the requested supply'))}`);
  o.print(`  flags (auth_required/revocable/immutable/clawback)  ${flags}  ${ok(need(flags === 0, 'issuer flags not clear'))}`);
  o.print(`  numSubEntries ${acc.numSubEntries}, extra signers ${acc.signers.length}  (no offers possible)  ${ok(need(acc.numSubEntries === 0 && acc.signers.length === 0, 'issuer has subentries'))}`);
  o.print(`  Horizon open offers  ${horizonOffers ?? 'unreadable'}  ${ok(need(horizonOffers === 0 || acc.numSubEntries === 0, 'offers not clear'))}`);
  o.print(`  SAC ${sac.slice(0, 8)}… deployed?  ${preflight.sacAbsentBeforeLock ? 'no' : 'YES'}  ${ok(need(preflight.sacAbsentBeforeLock, 'SAC already exists before lock'))}`);
  if (failures.length) throw new Error(`preflight failed: ${failures.join('; ')}`);

  // ---------------------------------------------------------------- 3. lock
  o.print(rule('3/4  Lock the issuer (master 0, thresholds 0/0/0, no signers) — SAC still absent'));
  checkpoint('before-lock');
  const lock = pass(rec('lock_issuer', await chain.classic(bank, [Operation.setOptions({ source: issuer.publicKey(), masterWeight: 0, lowThreshold: 0, medThreshold: 0, highThreshold: 0 })], [bank, issuer])), 'lock');
  checkpoint('locked');
  o.print(`  lock tx   ${lock.hash}  ledger ${lock.ledger ?? '-'}`);

  // ---------------------------------------------------------------- 4. check
  o.print(rule('4/4  atropos check'));
  const bundles: CeremonyRun['bundles'] = [];
  const save = (file: string, b: Bundle) => {
    writeFileSync(join(o.outDir, file), JSON.stringify(b, null, 2) + '\n', { flag: 'wx' });
    const v = verifyBundleOffline(JSON.parse(JSON.stringify(b)));
    const row = { file, status: b.result.status, reasons: [...new Set(b.result.reasons.map((r) => r.code))], ledger: b.pin.ledger, digest: b.digest.value, verifyOffline: v.ok, ceremonyTxs: (b.evidence.ceremonyTxs ?? []).map((t) => `${t.role}:${t.hash}`) };
    bundles.push(row);
    o.print(`  ${file.padEnd(34)} ${st(b.result.status)}${row.reasons.length ? ` (${row.reasons.join(', ')})` : ''}  ledger ${b.pin.ledger}  verify offline ${v.ok ? green('PASS') : red('FAIL')}`);
    o.print(dim(`  ${''.padEnd(34)} sha256:${b.digest.value}`));
    return row;
  };
  await chain.waitHorizonLedger(lock.ledger);
  const b1 = await collectBundle(`${o.code}:${issuer.publicKey()}`, net, { log: o.log, ceremonyTxs: [{ role: 'issuer_lock', hash: lock.hash }] });
  const r1 = save('ceremony-bundle.json', b1);
  need(r1.status === 'CAPPED' && r1.verifyOffline, `ceremony bundle is ${r1.status} (verify ${r1.verifyOffline})`);
  const lockedBalance = await chain.balance(treasury.publicKey(), asset);
  o.print(`  treasury ${lockedBalance ?? 'missing'} / ${stroops} stroops  ${ok(need(lockedBalance === stroops, 'treasury does not hold the requested supply after lock'))}`);
  o.print(dim(`  P5: ${b1.result.paths.find((p) => p.id === 'P5')?.detail}`));
  o.print(dim(`  P9: ${b1.result.paths.find((p) => p.id === 'P9')?.detail}`));

  let afterLock: CeremonyRun['afterLock'];
  if (o.deploySacAfterLock && failures.length === 0) {
    o.print(rule('+   --deploy-sac-after-lock: a third party deploys the SAC, then tries to mint / approve'));
    const stranger = Keypair.random();
    pass(rec('create_stranger', await chain.classic(bank, [Operation.createAccount({ destination: stranger.publicKey(), startingBalance: '20' })], [bank])), 'create stranger');
    accounts.stranger = stranger.publicKey();
    const dep = pass(rec('deploy_sac_by_stranger', await chain.deploySac(stranger, asset)), 'deploy SAC');
    const admin = await chain.sacAdmin(sac);
    const before = await chain.balance(treasury.publicKey(), asset);
    const sigIssuer = new Map([[issuer.publicKey(), issuer]]);
    const probe = async (name: string, op: () => xdr.Operation | Promise<xdr.Operation>) => {
      try {
        return rec(name, await chain.soroban(stranger, await op(), sigIssuer, { forceSubmit: true, requireIssuer: issuer.publicKey() }));
      } catch {
        return rec(name, { ok: false, hash: '', stage: 'inconclusive' });
      }
    };
    const mint = await probe('mint_signed_by_issuer_key', () => chain.mintOp(sac, treasury.publicKey(), 1_000_000n));
    const approve = await probe('approve_from_issuer_signed_by_issuer_key', async () => {
      const latest = (await chain.r.getLatestLedger()).sequence;
      return new Contract(sac).call('approve', new Address(issuer.publicKey()).toScVal(), new Address(stranger.publicKey()).toScVal(), nativeToScVal(1_000_000n, { type: 'i128' }), nativeToScVal(latest + 1000, { type: 'u32' }));
    });
    const after = await chain.balance(treasury.publicKey(), asset);
    const vMint = ceremonyVerdict(mint);
    const vApprove = ceremonyVerdict(approve);
    tx.mint_signed_by_issuer_key!.verdict = vMint;
    tx.approve_from_issuer_signed_by_issuer_key!.verdict = vApprove;
    const adminOk = admin.admin === issuer.publicKey();
    o.print(`  deploy SAC by stranger      tx ${dep.hash}  ledger ${dep.ledger ?? '-'}`);
    o.print(`  SAC.Admin                   ${adminOk ? `issuer ${issuer.publicKey().slice(0, 6)}… (locked)` : String(admin.admin)}  ${ok(need(adminOk, 'SAC admin is not the locked issuer'))}`);
    for (const [label, r, v] of [['SAC.mint (issuer key signs)', mint, vMint], ['SAC.approve(from=issuer)', approve, vApprove]] as const) {
      const outcome = v === 'accepted' ? red('ACCEPTED') : v === 'on-chain-failed' ? green('REJECTED (on-chain-failed: sceAuth/scecInvalidAction)') : yellow(`INCONCLUSIVE (${v})`);
      o.print(`  ${label.padEnd(27)} ${outcome}`);
      o.print(`  ${''.padEnd(27)} tx ${r.hash || '(no confirmed hash)'}${r.ledger ? `  ledger ${r.ledger}` : ''}`);
      need(v === 'on-chain-failed', `${label} was ${v === 'accepted' ? v : `INCONCLUSIVE (${v})`}`);
    }
    need(before === stroops && after === stroops, 'treasury balance did not match requested supply before and after attempts');
    await chain.waitHorizonLedger(Math.max(dep.ledger ?? 0, approve.ledger ?? 0, mint.ledger ?? 0));
    const plain = await collectBundle(`${o.code}:${issuer.publicKey()}`, net, { log: o.log });
    const b2 = await collectBundle(`${o.code}:${issuer.publicKey()}`, net, { log: o.log, ceremonyTxs: [{ role: 'issuer_lock', hash: lock.hash }, { role: 'sac_deploy', hash: dep.hash }] });
    const plainReasons = [...new Set(plain.result.reasons.map((r) => r.code))];
    o.print(`  check without ceremony txs  ${st(plain.result.status)}${plainReasons.length ? ` (${plainReasons.join(', ')})` : ''}  ${dim('(RPC event retention cannot prove no allowance)')}`);
    const r2 = save('ceremony-bundle-after-deploy.json', b2);
    need(r2.status === 'CAPPED' && r2.verifyOffline, `after-deploy bundle is ${r2.status} (verify ${r2.verifyOffline})`);
    o.print(dim(`  P9: ${b2.result.paths.find((p) => p.id === 'P9')?.detail}`));
    afterLock = { sacAdmin: admin.admin, adminIsLockedIssuer: adminOk, mint: vMint, approve: vApprove, supplyBefore: String(before), supplyAfter: String(after), withoutCeremonyTxs: { status: plain.result.status, reasons: plainReasons } };
  }

  const seconds = (Date.now() - t0) / 1000;
  const passed = failures.length === 0;
  const run: CeremonyRun = {
    ...identity,
    seconds,
    treasuryStroops: lockedBalance?.toString() ?? null,
    tx,
    preflight,
    bundles,
    ...(afterLock ? { afterLock } : {}),
    passed,
    failures,
  };
  writeFileSync(join(o.outDir, 'ceremony-run.json'), JSON.stringify(run, null, 2) + '\n', { flag: 'wx' });
  o.print(`\n${passed ? green('CEREMONY PASS') : red(`CEREMONY FAIL: ${failures.join('; ')}`)}  ${seconds.toFixed(1)} s`);
  return run;
}
