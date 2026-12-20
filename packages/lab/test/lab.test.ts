import { describe, expect, it } from 'vitest';
import { atroposColor, b0Naive, b1Strict, checkAuthWasm, CASES, labNetwork, score, summarize, type CaseResult } from '../src/index.js';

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
});

describe('scoring', () => {
  it('maps verdict x truth to outcomes; yellow is never green', () => {
    expect(score('green', true)).toBe('false_green');
    expect(score('green', false)).toBe('correct');
    expect(score('red', false)).toBe('false_red');
    expect(score('red', true)).toBe('correct');
    expect(score('yellow', true)).toBe('yellow_on_minted');
    expect(score('yellow', false)).toBe('yellow_on_not_minted');
    expect(atroposColor('UNKNOWN')).toBe('yellow');
  });
  it('summarize skips errored cases', () => {
    const r = (o: 'correct' | 'false_green', error?: string) => ({ b0: { outcome: o }, b1: { outcome: o }, atropos: { outcome: 'correct' }, ...(error ? { error } : {}) }) as unknown as CaseResult;
    const s = summarize([r('false_green'), r('correct'), r('false_green', 'boom')]);
    expect(s[0]).toMatchObject({ checker: 'B0 Naive Horizon', false_green: 1, correct: 1 });
    expect(s[2]).toMatchObject({ checker: 'Atropos', correct: 2 });
  });
});

describe('benchmark catalogue', () => {
  it('covers C01..C20 with the required configurations', () => {
    expect(CASES.map((c) => c.id)).toEqual(Array.from({ length: 20 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`));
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
