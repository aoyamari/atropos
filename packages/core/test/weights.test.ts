import { describe, expect, it } from 'vitest';
import { authorityOf } from '../src/index.js';
import { account, ISSUER } from './helpers.js';

describe('authorityOf', () => {
  it('C16 (Uji B): master 0, no signers, thresholds 0/0/0 => no authority', () => {
    expect(authorityOf(account(ISSUER)).authority).toBe('no');
  });
  it('master 1 with thresholds 0 => authority (weight 1 >= max(0,1))', () => {
    expect(authorityOf(account(ISSUER, { thresholds: { master: 1, low: 0, med: 0, high: 0 } })).authority).toBe('yes');
  });
  it('weights below MED and HIGH => no authority', () => {
    expect(authorityOf(account(ISSUER, { thresholds: { master: 1, low: 44, med: 44, high: 44 }, signers: [{ kind: 'ed25519', key: 'G', weight: 20 }] })).authority).toBe('no');
  });
  it('reaching only HIGH still counts (re-key then mint)', () => {
    expect(authorityOf(account(ISSUER, { thresholds: { master: 5, low: 0, med: 255, high: 5 } })).authority).toBe('yes');
  });
  it('weight-0 signers never count', () => {
    expect(authorityOf(account(ISSUER, { signers: [{ kind: 'ed25519', key: 'G', weight: 0 }] })).authority).toBe('no');
  });
  it('signed-payload signers are strong', () => {
    expect(authorityOf(account(ISSUER, { thresholds: { master: 0, low: 1, med: 1, high: 1 }, signers: [{ kind: 'signedPayload', key: 'G', weight: 1 }] })).authority).toBe('yes');
  });
  it('pre-auth / hash(x) only => separate verdicts', () => {
    const th = { master: 0, low: 2, med: 2, high: 2 };
    expect(authorityOf(account(ISSUER, { thresholds: th, signers: [{ kind: 'preAuthTx', key: 'T', weight: 2 }] })).authority).toBe('preauth');
    expect(authorityOf(account(ISSUER, { thresholds: th, signers: [{ kind: 'hashX', key: 'X', weight: 2 }] })).authority).toBe('hashx');
    expect(authorityOf(account(ISSUER, { thresholds: th, signers: [{ kind: 'hashX', key: 'X', weight: 1 }, { kind: 'preAuthTx', key: 'T', weight: 1 }] })).authority).toBe('preauth+hashx');
  });
  it('non-existent account has no authority (handled as MERGED / NONEXISTENT elsewhere)', () => {
    expect(authorityOf(account(ISSUER, { exists: false, thresholds: { master: 1, low: 0, med: 0, high: 0 } })).authority).toBe('no');
  });
});
