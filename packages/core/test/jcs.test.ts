import { describe, expect, it } from 'vitest';
import { jcs, sha256Hex } from '../src/index.js';

describe('RFC 8785 JCS', () => {
  it('sorts keys by UTF-16 code units and strips whitespace', () => {
    // RFC 8785 §3.2.3 sorting example (subset)
    const input = { '\u20ac': 'Euro Sign', '\r': 'Carriage Return', '\ufb33': 'Hebrew Letter Dalet With Dagesh', '1': 'One', '\ud83d\ude00': 'Emoji: Grinning Face', '\u0080': 'Control', '\u00f6': 'Latin Small Letter O With Diaeresis' };
    const out = jcs(input);
    // read key order from the string (JSON.parse would hoist integer-like keys)
    const keys = [...out.matchAll(/"((?:[^"\\]|\\.)*)":/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);
    expect(keys).toEqual(['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33']);
  });
  it('serializes numbers like ECMAScript (RFC 8785 §3.2.2.3)', () => {
    expect(jcs([0, -0, 1e21, 1e-7, 333333333.3333333, 4.5, 2 ** 53])).toBe('[0,0,1e+21,1e-7,333333333.3333333,4.5,9007199254740992]');
  });
  it('RFC 8785 §3.2.2 example structure', () => {
    const v = { numbers: [Number('333333333.33333329'), 1e30, 4.5, 2e-3, 0.000000000000000000000000001], string: '\u20ac$\u000f\u000aA\'\u0042\u0022\u005c\\"/', literals: [null, true, false] };
    expect(jcs(v)).toBe('{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
  });
  it('rejects values JSON cannot carry', () => {
    expect(() => jcs(Number.NaN)).toThrow();
    expect(() => jcs(1n as unknown)).toThrow();
  });
  it('rejects lone surrogates in strings and keys (not valid I-JSON)', () => {
    expect(() => jcs('\ud800')).toThrow();
    expect(() => jcs({ '\udc00': 1 })).toThrow();
    expect(() => jcs(['ok', 'x\ud83d'])).toThrow();
    expect(jcs('\ud83d\ude00')).toBe('"\ud83d\ude00"'.replace('\\ud83d\\ude00', '\ud83d\ude00'));
  });
  it('digest is order-independent for object keys', () => {
    expect(sha256Hex(jcs({ a: 1, b: [1, 2] }))).toBe(sha256Hex(jcs({ b: [1, 2], a: 1 })));
  });
});
