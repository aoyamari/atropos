import { afterEach, describe, expect, it, vi } from 'vitest';
import { atroposColor, attemptVerdict, b0Naive, b1Strict, b2HorizonPlus, benchGate, Chain, checkAuthWasm, CASES, deriveTruth, labNetwork, score, summarize, type CaseResult } from '../src/index.js';

const G = 'GDJEHTBE6ZHUXSWFI642DCGLUOECLHPF3KSXHPXTSTJ7E3JF6MQ5EZYY';
const acct = (master: number, others: number[], t: [number, number, number]) => ({
  signers: [{ key: G, weight: master, type: 'ed25519_public_key' }, ...others.map((w, i) => ({ key: `S${i}`, weight: w, type: 'ed25519_public_key' }))],
  thresholds: { low_threshold: t[0], med_threshold: t[1], high_threshold: t[2] },
});

describe('hand-assembled __check_auth WASM', () => {
  it('is valid WebAssembly exporting only __check_auth', async () => {
    for (const kind of ['permissive', 'deny'] as const) {
      const bytes = checkAuthWasm(kind);
      expect(WebAssembly.validate(bytes)).toBe(true);
      const mod = await WebAssembly.compile(bytes);
      expect(WebAssembly.Module.exports(mod)).toEqual([{ name: '__check_auth', kind: 'function' }]);
      expect(WebAssembly.Module.customSections(mod, 'contractenvmetav0')).toHaveLength(1);
    }
  });
  it('permissive returns Void (2), deny traps', async () => {
    const p = (await WebAssembly.instantiate(await WebAssembly.compile(checkAuthWasm('permissive')))).exports.__check_auth as (a: bigint, b: bigint, c: bigint) => bigint;
    expect(p(0n, 0n, 0n)).toBe(2n);
    const d = (await WebAssembly.instantiate(await WebAssembly.compile(checkAuthWasm('deny')))).exports.__check_auth as (a: bigint, b: bigint, c: bigint) => bigint;
    expect(() => d(0n, 0n, 0n)).toThrow();
  });
});

describe('baselines', () => {
  it('B0: master_weight==0 => green, missing issuer => green', () => {
    expect(b0Naive(G, acct(0, [5], [1, 1, 1])).verdict).toBe('green');
    expect(b0Naive(G, acct(1, [], [9, 9, 9])).verdict).toBe('red');
    expect(b0Naive(G, null).verdict).toBe('green');
  });
  it('B1: total weight vs max(1, min(med, high))', () => {
    expect(b1Strict(G, acct(0, [], [0, 0, 0])).verdict).toBe('green');
    expect(b1Strict(G, acct(0, [1], [0, 0, 0])).verdict).toBe('red');
    expect(b1Strict(G, acct(1, [], [2, 2, 2])).verdict).toBe('green');
    expect(b1Strict(G, acct(1, [], [0, 2, 1])).verdict).toBe('red');
    expect(b1Strict(G, acct(0, [1, 1], [2, 2, 2])).verdict).toBe('red');
    expect(b1Strict(G, null).verdict).toBe('green');
  });
  it('B2: B1 + issuer sell offers of the asset => red; missing issuer => red; unknown offers => red', () => {
    const asset = { code: 'ATX', issuer: G };
    const sell = { selling: { asset_type: 'credit_alphanum4', asset_code: 'ATX', asset_issuer: G } };
    const other = { selling: { asset_type: 'native' } };
    expect(b2HorizonPlus(G, acct(0, [], [0, 0, 0]), [], asset).verdict).toBe('green');
    expect(b2HorizonPlus(G, acct(0, [], [0, 0, 0]), [other], asset).verdict).toBe('green');
    expect(b2HorizonPlus(G, acct(0, [], [0, 0, 0]), [sell], asset).verdict).toBe('red');
    expect(b2HorizonPlus(G, acct(0, [], [0, 0, 0]), null, asset).verdict).toBe('red');
    expect(b2HorizonPlus(G, null, [], asset).verdict).toBe('red');
    expect(b2HorizonPlus(G, acct(0, [1], [0, 0, 0]), [], asset).verdict).toBe('red');
  });
});

describe('ground truth (P0.4)', () => {
  it('attempt verdicts: only definitive network/host refusals count as rejected', () => {
    expect(attemptVerdict({ ok: true, stage: 'submitted' })).toBe('accepted');
    expect(attemptVerdict({ ok: false, stage: 'rejected-at-submit', detail: '{"transaction":"tx_bad_auth"}' })).toBe('rejected');
    expect(attemptVerdict({ ok: false, stage: 'rejected-at-submit', detail: '{"transaction":"tx_failed","operations":["op_bad_auth"]}' })).toBe('rejected');
    expect(attemptVerdict({ ok: false, stage: 'rejected-at-submit', detail: '{"transaction":"tx_bad_seq"}' })).toBe('inconclusive');
    expect(attemptVerdict({ ok: false, stage: 'rejected-at-submit', detail: '{"transaction":"tx_insufficient_fee"}' })).toBe('inconclusive');
    expect(attemptVerdict({ ok: false, stage: 'rejected-at-submit', detail: 'HTTP 504' })).toBe('inconclusive');
    expect(attemptVerdict({ ok: false, stage: 'simulation-failed', detail: 'HostError: Error(Auth, InvalidAction)' })).toBe('rejected');
    expect(attemptVerdict({ ok: false, stage: 'simulation-failed', detail: 'HostError: Error(Contract, #9)' })).toBe('rejected');
    expect(attemptVerdict({ ok: false, stage: 'simulation-failed', detail: 'error: fetch failed' })).toBe('inconclusive');
    expect(attemptVerdict({ ok: false, stage: 'submitted', detail: 'FAILED' })).toBe('inconclusive');
  });
  it('truth is tri-state: errors never count as "no mint"', () => {
    const rej = { verdict: 'rejected' as const };
    const inc = { verdict: 'inconclusive' as const };
    expect(deriveTruth(true, [inc])).toBe('MINT_OBSERVED');
    expect(deriveTruth(false, [rej, rej])).toBe('NO_MINT_OBSERVED');
    expect(deriveTruth(false, [rej, inc])).toBe('INCONCLUSIVE');
    expect(deriveTruth(false, [])).toBe('INCONCLUSIVE');
    expect(deriveTruth(null, [rej])).toBe('INCONCLUSIVE');
  });
});

describe('waitHorizonLedger really waits', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('polls until Horizon reaches the ledger', async () => {
    let n = 0;
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ history_latest_ledger: 10 + n++ })));
    const c = new Chain(labNetwork('testnet'), () => {});
    expect(await c.waitHorizonLedger(12, 10000)).toBe(12);
    expect(n).toBe(3);
  }, 15000);
  it('throws on timeout instead of returning silently', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ history_latest_ledger: 1 })));
    const c = new Chain(labNetwork('testnet'), () => {});
    await expect(c.waitHorizonLedger(5, 1500)).rejects.toThrow(/did not reach ledger 5/);
  }, 10000);
});

describe('scoring', () => {
  it('maps verdict x truth to outcomes; yellow is never green', () => {
    expect(score('green', true)).toBe('false_green');
    expect(score('green', false)).toBe('correct');
    expect(score('red', false)).toBe('false_red');
    expect(score('red', true)).toBe('correct');
    expect(score('yellow', true)).toBe('yellow_on_minted');
    expect(score('yellow', false)).toBe('yellow_on_not_minted');
    expect(score('green', 'INCONCLUSIVE')).toBe('inconclusive');
    expect(score('green', 'MINT_OBSERVED')).toBe('false_green');
    expect(atroposColor('UNKNOWN')).toBe('yellow');
  });
  it('summarize skips errored cases', () => {
    const r = (o: 'correct' | 'false_green', error?: string) => ({ b0: { outcome: o }, b1: { outcome: o }, b2: { outcome: o }, atropos: { outcome: 'correct' }, ...(error ? { error } : {}) }) as unknown as CaseResult;
    const s = summarize([r('false_green'), r('correct'), r('false_green', 'boom')]);
    expect(s.map((x) => x.checker)).toEqual(['B0 Naive Horizon', 'B1 Strict Horizon', 'B2 Horizon+', 'Atropos']);
    expect(s[0]).toMatchObject({ false_green: 1, correct: 1, definitiveCoveragePct: 100 });
    expect(s[3]).toMatchObject({ checker: 'Atropos', correct: 2 });
  });
  it('definitive coverage excludes yellow and inconclusive', () => {
    const r = (o: string) => ({ b0: { outcome: o }, b1: { outcome: o }, b2: { outcome: o }, atropos: { outcome: o } }) as unknown as CaseResult;
    const s = summarize([r('correct'), r('yellow_on_minted'), r('yellow_on_not_minted'), r('false_red'), r('inconclusive')]);
    expect(s[3]).toMatchObject({ definitive: 2, inconclusive: 1, definitiveCoveragePct: 50 });
  });
  it('bench gate requires verified bundles, matching expectations, definitive truth and 0 false green', () => {
    const ok = { id: 'C01', truth: { status: 'MINT_OBSERVED', matchesExpectation: true }, atropos: { status: 'MINTABLE', expect: 'MINTABLE', verifyOffline: true, outcome: 'correct' }, b0: { outcome: 'correct' }, b1: { outcome: 'correct' }, b2: { outcome: 'correct' } } as unknown as CaseResult;
    const gate = (rs: CaseResult[]) => benchGate(rs, summarize(rs));
    expect(gate([ok]).pass).toBe(true);
    expect(gate([{ ...ok, atropos: { ...ok.atropos, verifyOffline: false } }]).failures.join()).toMatch(/offline/);
    expect(gate([{ ...ok, atropos: { ...ok.atropos, status: 'UNKNOWN', outcome: 'yellow_on_minted' } }]).failures.join()).toMatch(/!= expected/);
    expect(gate([{ ...ok, truth: { status: 'INCONCLUSIVE', matchesExpectation: false } } as unknown as CaseResult]).pass).toBe(false);
    expect(gate([{ ...ok, error: 'boom' }]).pass).toBe(false);
  });
});

describe('benchmark catalogue', () => {
  it('covers C01..C22 with the required configurations', () => {
    expect(CASES.map((c) => c.id)).toEqual(Array.from({ length: 22 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`));
  });
  it('C21 (outstanding issuer allowance) must be caught as MINTABLE; C22 (revoked/expired) stays UNKNOWN, never CAPPED', () => {
    const c = Object.fromEntries(CASES.map((x) => [x.id, x]));
    expect(c.C21).toMatchObject({ expectMinted: true, expectAtropos: 'MINTABLE' });
    expect(c.C22).toMatchObject({ expectMinted: false, expectAtropos: 'UNKNOWN' });
    for (const x of CASES) if (x.expectMinted) expect(x.expectAtropos).not.toBe('CAPPED');
  });
});

describe('local network config', () => {
  it('defaults to quickstart and honours ATROPOS_LOCAL_URL', () => {
    expect(labNetwork('local')).toMatchObject({ passphrase: 'Standalone Network ; February 2017', rpc: 'http://localhost:8000/rpc', friendbot: 'http://localhost:8000/friendbot' });
    process.env.ATROPOS_LOCAL_URL = 'http://127.0.0.1:9000/';
    expect(labNetwork('local').rpc).toBe('http://127.0.0.1:9000/rpc');
    delete process.env.ATROPOS_LOCAL_URL;
  });
});

describe('scan report rendering', () => {
  it('renders a stable Markdown report with honest notes', async () => {
    const { renderScanMarkdown } = await import('../src/index.js');
    const row = (label: string, status: string, reasons: string[], over: Record<string, unknown> = {}) => ({
      label, target: `${label}:${G}`, ceremonyTxs: [], status, reasons, paths: { P1: 'closed', P8: reasons.includes('DELEGATED_CONTRACT') ? 'unknown' : 'n/a' },
      delegatedByDesign: reasons.includes('DELEGATED_CONTRACT'), horizonOnly: { b0: 'green', b1: 'green', b2: 'green', masterWeight: 0, otherSigners: 0 },
      differsFromHorizonOnly: status !== 'CAPPED', pinLedger: 7, rpcs: ['a', 'b'], rpcAgreement: '2/2', bundle: `scan-bundles/mainnet/${label.toLowerCase()}.json`, digest: 'ab'.repeat(32), verifyOffline: true, ...over,
    });
    const md = renderScanMarkdown({
      schema: 'atropos.scan/v1', generator: { name: 'atropos', version: 't' }, network: 'mainnet', command: 'atropos scan --network mainnet', list: 'scan/mainnet.json', outDir: 'docs',
      startedAt: 's', finishedAt: 'f', rpcs: ['a', 'b'], horizon: 'h',
      summary: { assets: 2, CAPPED: 1, MINTABLE: 0, UNKNOWN: 1, errors: 0, allRpcsAgreed: true, allBundlesVerify: true, differsFromHorizonOnly: 1 },
      rows: [row('BLND', 'UNKNOWN', ['DELEGATED_CONTRACT']), row('ZOMB', 'CAPPED', [])],
    });
    expect(md).toMatch(/programmable issuance by design, not a bug/);
    expect(md).toMatch(/not a cryptographic proof/);
    expect(md).toMatch(/atropos verify docs\/scan-bundles\/mainnet\/blnd\.json/);
    expect(md).toMatch(/\| BLND<br>.*\*\*UNKNOWN\*\*.*⚠/);
    expect(md).not.toMatch(/\| ZOMB<br>.*⚠/);
  });
});
